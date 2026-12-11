import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, beforeEach, describe, test } from "node:test";
import { activate, as, callApi, catchRedirect, form, signIn, startTestApp } from "./helpers/app.mjs";
import { flushAfter } from "./stubs/next-server.mjs";
import { published } from "./stubs/qstash.mjs";

// maiteam (PATCHES.md P6, r13 QA): who a sequence's unsubscribes are credited to, and that a failed write on the way
// is put right by the provider's retry, without counting a reader twice. Synthetic records only; nothing leaves the
// process.

let app;
let m;
let processed = 0;

before(async () => {
	app = await startTestApp({ QSTASH_CURRENT_SIGNING_KEY: "sig-current", QSTASH_NEXT_SIGNING_KEY: "sig-next" });
	m = {
		apiKeys: await import("../app/(app)/api-keys/actions.js"),
		newsletters: await import("../app/(app)/newsletters/actions.js"),
		unsubscribeRoute: await import("../app/api/unsubscribe/route.js"),
		store: await import("../lib/maiteam/sequence-store.js"),
		delivery: await import("../lib/maiteam/sequence-delivery.js"),
		events: await import("../lib/email-events.js"),
		unsubscribe: await import("../lib/unsubscribe.js"),
		gate: await import("../lib/maiteam/send-gate.js"),
		Campaign: (await import("../models/Campaign.js")).default,
		Contact: (await import("../models/Contact.js")).default,
		Enrollment: (await import("../models/Enrollment.js")).default,
		Message: (await import("../models/Message.js")).default,
		Sequence: (await import("../models/Sequence.js")).default,
	};
});

after(() => app?.stop());

beforeEach(() => {
	processed = published.length;
	m.gate.setSendGateSeamsForTests({ waitForSlot: async () => {} });
});

async function customer(slug) {
	const user = await signIn(`${slug}@example.com`);
	await activate(user);
	const url = await as(user, () =>
		catchRedirect(m.newsletters.saveNewsletter(null, form({ name: `${slug} news`, slug, fromEmail: `hello@${slug}.mailcheapmail.com`, postalAddress: "1 Main St, Paris" })))
	);
	user.newsletterId = url.split("/").at(-1);
	user.key = (await as(user, () => m.apiKeys.createApiKey(null, form({ name: "Site", level: "full" })))).key;
	return user;
}

// A sequence of two steps, day 0 and day 1, and readers who got step 1: each enrollment stays open for step 2.
async function readersOfSequence(user, slug, emails) {
	const response = await callApi("POST", "/api/v1/sequences", {
		key: user.key,
		body: {
			status: "active",
			name: slug,
			slug,
			steps: [0, 1].map((delayDays, index) => ({ delayDays, subject: `${slug} ${index + 1}`, previewText: `${slug} ${index + 1}`, markdown: `${slug} body ${index + 1}` })),
		},
	});
	assert.equal(response.status, 201, JSON.stringify(response.body));
	for (const email of emails) {
		await callApi("POST", "/api/v1/contacts", { key: user.key, body: { email, sequence: slug } });
		await flushAfter();
	}
	const end = published.length;
	while (processed < end) {
		const job = published[processed++];
		if (!job.url.endsWith("/api/jobs/sequence-step")) continue;
		await m.store.runSequenceStep({ ...job.body, now: Math.max(Date.now(), (job.notBefore ?? 0) * 1000 + 1000) });
	}
	const readers = [];
	for (const email of emails) {
		const contact = await m.Contact.findOne({ accountId: user.accountId, email }).lean();
		const message = await m.Message.findOne({ accountId: user.accountId, kind: "sequence", contactId: contact._id }).lean();
		assert.ok(message?.sentAt, `step 1 went out to ${email}`);
		readers.push({ contact, message });
	}
	return readers;
}

const sequenceOf = (user, slug) => m.Sequence.findOne({ accountId: user.accountId, slug }).lean();
const messageOf = (user, _id) => m.Message.findOne({ accountId: user.accountId, _id }).lean();
const enrollmentStatus = async (user, contact) => (await m.Enrollment.findOne({ accountId: user.accountId, contactId: contact._id }).lean()).status;
const providerEvent = (user, { contact, message }) => ({
	type: "unsubscribe",
	accountId: String(user.accountId),
	messageId: String(message._id),
	email: contact.email,
	emails: [contact.email],
});

// Another email to the reader, made with the id given and sent at the time given.
async function otherEmail(user, contact, kind, { _id = new m.Message.base.Types.ObjectId(), sentAt, ...fields }) {
	await m.Message.collection.insertOne({ _id, accountId: user.accountId, newsletterId: contact.newsletterId, contactId: contact._id, kind, status: "sent", email: contact.email, sentAt, ...fields });
	return _id;
}

// A fresh id made at the second given: an email "made" then.
function idMadeAt(seconds) {
	return new m.Message.base.Types.ObjectId(Math.floor(seconds).toString(16).padStart(8, "0") + randomBytes(8).toString("hex"));
}

// The next call of model[method] fails as a lost write would; later calls work.
function failNextCall(model, method, label) {
	const own = Object.hasOwn(model, method);
	const original = model[method];
	const restore = () => (own ? (model[method] = original) : delete model[method]);
	model[method] = () => {
		restore();
		throw new Error(label);
	};
	return restore;
}

// The next call of model[method] whose arguments match fails as a lost write would; every other call works.
function failNextMatching(model, method, matches, label) {
	const own = Object.hasOwn(model, method);
	const original = model[method];
	const restore = () => (own ? (model[method] = original) : delete model[method]);
	model[method] = function (...args) {
		if (!matches(...args)) return original.apply(this, args);
		restore();
		throw new Error(label);
	};
	return restore;
}

const contactOf = (user, contact) => m.Contact.findOne({ accountId: user.accountId, _id: contact._id }).lean();

async function clickUnsubscribe(contact) {
	const token = m.unsubscribe.createUnsubscribeToken({ contactId: contact._id, newsletterId: contact.newsletterId });
	const response = await m.unsubscribeRoute.POST(new Request(`http://localhost:3000/api/unsubscribe?token=${token}`, { method: "POST" }));
	assert.equal(response.status, 200);
	await flushAfter();
}

describe("a sequence's unsubscribes (P6, r13)", () => {
	test("the latest email by when it went out wins: a sequence email made first but sent after a campaign counts for its sequence", async () => {
		const user = await customer("unsub-sent-order");
		const [reader] = await readersOfSequence(user, "delayed", ["reader@unsub-sent-order.example.org"]);
		const { insertedId: campaignId } = await m.Campaign.collection.insertOne({
			accountId: user.accountId,
			newsletterId: reader.contact.newsletterId,
			subject: "An issue made later, sent first",
			status: "sent",
			startedAt: new Date(Date.now() + 60_000),
			stats: { sent: 1, unsubscribed: 0 },
		});
		// The campaign's Message is made after the sequence's (a larger id) but goes out first.
		const campaignMessageId = await otherEmail(user, reader.contact, "campaign", { campaignId, sentAt: new Date(Date.now() + 60_000) });
		assert.ok(String(campaignMessageId) > String(reader.message._id));
		await m.Message.updateOne({ accountId: user.accountId, _id: reader.message._id }, { $set: { sentAt: new Date(Date.now() + 120_000) } });

		await clickUnsubscribe(reader.contact);

		assert.ok((await messageOf(user, reader.message._id)).unsubscribedAt, "the sequence email is the one they left from");
		assert.equal((await sequenceOf(user, "delayed")).stats.unsubscribed, 1);
		assert.equal((await messageOf(user, campaignMessageId)).unsubscribedAt, undefined);
		assert.equal((await m.Campaign.findOne({ accountId: user.accountId, _id: campaignId }).lean()).stats.unsubscribed, 0);
	});

	test("the reverse order: a campaign made first but sent after the sequence email keeps the credit", async () => {
		const user = await customer("unsub-sent-reverse");
		const [reader] = await readersOfSequence(user, "earlier", ["reader@unsub-sent-reverse.example.org"]);
		const { insertedId: campaignId } = await m.Campaign.collection.insertOne({
			accountId: user.accountId,
			newsletterId: reader.contact.newsletterId,
			subject: "An issue queued first, sent last",
			status: "sent",
			startedAt: new Date(Date.now() - 3_600_000),
			stats: { sent: 1, unsubscribed: 0 },
		});
		// A smaller id than the sequence's Message, a later sentAt.
		const campaignMessageId = await otherEmail(user, reader.contact, "campaign", {
			_id: idMadeAt((Date.now() - 3_600_000) / 1000),
			campaignId,
			sentAt: new Date(Date.now() + 60_000),
		});
		assert.ok(String(campaignMessageId) < String(reader.message._id));

		await clickUnsubscribe(reader.contact);

		assert.equal((await messageOf(user, reader.message._id)).unsubscribedAt, undefined, "the sequence email came before the campaign's");
		assert.equal((await sequenceOf(user, "earlier")).stats.unsubscribed, 0);
		assert.ok((await messageOf(user, campaignMessageId)).unsubscribedAt);
		assert.equal((await m.Campaign.findOne({ accountId: user.accountId, _id: campaignId }).lean()).stats.unsubscribed, 1);
	});

	test("an automation email competes by when it went out too, and the newer id breaks a tie", async () => {
		const user = await customer("unsub-automation");
		const [later, earlier, tied, tiedOlder] = await readersOfSequence(user, "versus", [
			"later@unsub-automation.example.org",
			"earlier@unsub-automation.example.org",
			"tied@unsub-automation.example.org",
			"tied-older@unsub-automation.example.org",
		]);
		const automationId = new m.Message.base.Types.ObjectId();
		const stepId = new m.Message.base.Types.ObjectId();
		const credit = ({ contact }) => m.delivery.creditSequenceUnsubscribe({ accountId: user.accountId, contactId: contact._id, newsletterId: contact.newsletterId, at: new Date() });
		const sentAtOf = async ({ message }) => (await messageOf(user, message._id)).sentAt;
		const older = (reader) => idMadeAt(reader.message._id.getTimestamp().getTime() / 1000 - 60);

		// The sequence email went out after an automation email made later: the sequence's.
		await otherEmail(user, later.contact, "automation", { automationId, stepId, sentAt: new Date((await sentAtOf(later)).getTime() - 60_000) });
		assert.equal(await credit(later), true);
		// The automation email, made first, went out after the sequence email: not the sequence's.
		await otherEmail(user, earlier.contact, "automation", { _id: older(earlier), automationId, stepId, sentAt: new Date((await sentAtOf(earlier)).getTime() + 60_000) });
		assert.equal(await credit(earlier), false);
		assert.equal((await messageOf(user, earlier.message._id)).unsubscribedAt, undefined);
		// Sent at the same time: the newer id wins, either way round.
		await otherEmail(user, tied.contact, "automation", { _id: older(tied), automationId, stepId, sentAt: await sentAtOf(tied) });
		assert.equal(await credit(tied), true);
		await otherEmail(user, tiedOlder.contact, "automation", { automationId, stepId, sentAt: await sentAtOf(tiedOlder) });
		assert.equal(await credit(tiedOlder), false);

		assert.equal((await sequenceOf(user, "versus")).stats.unsubscribed, 2);
	});

	test("the provider's unsubscribe: a failed count is put right by the retry, once, and the series ends before the count", async () => {
		const user = await customer("unsub-count-fails");
		const [reader] = await readersOfSequence(user, "counted", ["reader@unsub-count-fails.example.org"]);
		const event = providerEvent(user, reader);

		const restore = failNextCall(m.Sequence, "findOneAndUpdate", "lost counter write");
		try {
			await assert.rejects(m.events.handleEmailEvent(event), /lost counter write/);
		} finally {
			restore();
		}
		assert.equal((await m.Contact.findOne({ accountId: user.accountId, _id: reader.contact._id }).lean()).status, "unsubscribed");
		assert.ok((await messageOf(user, reader.message._id)).unsubscribedAt, "marked before the count");
		assert.equal(await enrollmentStatus(user, reader.contact), "cancelled", "the series ended before the count failed");
		assert.equal((await sequenceOf(user, "counted")).stats.unsubscribed, 0);

		// The provider delivers the event again: the contact has already moved, and the count is put right.
		await m.events.handleEmailEvent(event);
		assert.equal((await sequenceOf(user, "counted")).stats.unsubscribed, 1);
		// And again: still one reader.
		await m.events.handleEmailEvent(event);
		assert.equal((await sequenceOf(user, "counted")).stats.unsubscribed, 1);
		assert.equal(await enrollmentStatus(user, reader.contact), "cancelled");
	});

	test("the provider's unsubscribe: a failed cancel is finished by the retry, whatever the contact's status by then", async () => {
		const user = await customer("unsub-cancel-fails");
		const [reader] = await readersOfSequence(user, "ending", ["reader@unsub-cancel-fails.example.org"]);
		const event = providerEvent(user, reader);

		const restore = failNextCall(m.Enrollment, "find", "lost enrollment read");
		try {
			await assert.rejects(m.events.handleEmailEvent(event), /lost enrollment read/);
		} finally {
			restore();
		}
		assert.equal((await m.Contact.findOne({ accountId: user.accountId, _id: reader.contact._id }).lean()).status, "unsubscribed");
		assert.ok((await messageOf(user, reader.message._id)).unsubscribedAt);
		assert.equal(await enrollmentStatus(user, reader.contact), "active");

		await m.events.handleEmailEvent(event);
		assert.equal(await enrollmentStatus(user, reader.contact), "cancelled");
		assert.equal((await sequenceOf(user, "ending")).stats.unsubscribed, 1);
	});

	test("the provider's unsubscribe: a pause lost after the count is made by the retry", async () => {
		const user = await customer("unsub-pause-fails");
		const [reader] = await readersOfSequence(user, "level", ["reader@unsub-pause-fails.example.org"]);
		// 19 of the sequence's 20 readers have already left: this one reaches upstream's minimum of 20, at 100%.
		const sequence = await sequenceOf(user, "level");
		for (let index = 0; index < 19; index++) {
			await m.Message.collection.insertOne({
				accountId: user.accountId,
				newsletterId: reader.contact.newsletterId,
				contactId: new m.Message.base.Types.ObjectId(),
				kind: "sequence",
				sequenceId: sequence._id,
				enrollmentId: new m.Message.base.Types.ObjectId(),
				stepPosition: 1,
				status: "delivered",
				email: `left-${index}@unsub-pause-fails.example.org`,
				sentAt: new Date(),
				unsubscribedAt: new Date(),
			});
		}
		await m.Sequence.updateOne({ accountId: user.accountId, _id: sequence._id }, { $set: { "stats.sent": 20, "stats.unsubscribed": 19 } });
		const event = providerEvent(user, reader);

		const restore = failNextCall(m.Sequence, "updateOne", "lost pause write");
		try {
			await assert.rejects(m.events.handleEmailEvent(event), /lost pause write/);
		} finally {
			restore();
		}
		const counted = await sequenceOf(user, "level");
		assert.equal(counted.stats.unsubscribed, 20);
		assert.equal(counted.status, "active", "counted, but the pause was lost");

		await m.events.handleEmailEvent(event);
		const paused = await sequenceOf(user, "level");
		assert.equal(paused.status, "paused");
		assert.match(paused.pauseReason, /^Unsubscribe rate of 100\.00% on this sequence \(limit 2\.00%\)\./);
		assert.equal(paused.stats.unsubscribed, 20, "the retry counts the reader once");
	});

	test("the provider's unsubscribe: a failed mark is put right by the retry, from the move this event made, once", async () => {
		const user = await customer("unsub-mark-fails");
		const [reader] = await readersOfSequence(user, "marked", ["reader@unsub-mark-fails.example.org"]);
		const event = providerEvent(user, reader);

		const isMark = (filter, update) => String(filter?._id) === String(reader.message._id) && update?.$min?.unsubscribedAt;
		const restore = failNextMatching(m.Message, "updateOne", isMark, "lost mark write");
		try {
			await assert.rejects(m.events.handleEmailEvent(event), /lost mark write/);
		} finally {
			restore();
		}
		// The move happened and names the email it came from; the mark and everything after it were lost.
		const moved = await contactOf(user, reader.contact);
		assert.equal(moved.status, "unsubscribed");
		const change = moved.statusChanges.at(-1);
		assert.deepEqual([change.to, change.via, String(change.messageId)], ["unsubscribed", "provider", String(reader.message._id)]);
		assert.equal((await messageOf(user, reader.message._id)).unsubscribedAt, undefined);
		assert.equal((await sequenceOf(user, "marked")).stats.unsubscribed, 0);

		// The provider delivers the event again: the contact has already moved, and this event's move is the one recorded,
		// so the email is marked at the time of the move, the series ends and the count is put right.
		await m.events.handleEmailEvent(event);
		assert.equal((await messageOf(user, reader.message._id)).unsubscribedAt?.getTime(), change.at.getTime());
		assert.equal(await enrollmentStatus(user, reader.contact), "cancelled");
		assert.equal((await sequenceOf(user, "marked")).stats.unsubscribed, 1);
		// And again: still one reader, one change.
		await m.events.handleEmailEvent(event);
		assert.equal((await sequenceOf(user, "marked")).stats.unsubscribed, 1);
		assert.equal((await contactOf(user, reader.contact)).statusChanges.filter(({ to }) => to === "unsubscribed").length, 1);
	});

	test("the provider's event for a reader's other sequence email, after they left from the first, isn't credited", async () => {
		const user = await customer("unsub-other-step");
		const [reader] = await readersOfSequence(user, "left-from", ["reader@unsub-other-step.example.org"]);
		const created = await callApi("POST", "/api/v1/sequences", {
			key: user.key,
			body: { status: "active", name: "other", slug: "other", steps: [{ delayDays: 0, subject: "other 1", previewText: "other 1", markdown: "other body" }] },
		});
		assert.equal(created.status, 201, JSON.stringify(created.body));
		const other = await sequenceOf(user, "other");
		const otherId = await otherEmail(user, reader.contact, "sequence", {
			sentAt: new Date(Date.now() - 60_000),
			sequenceId: other._id,
			enrollmentId: new m.Message.base.Types.ObjectId(),
			stepPosition: 1,
		});

		await m.events.handleEmailEvent(providerEvent(user, reader));
		assert.ok((await messageOf(user, reader.message._id)).unsubscribedAt);
		assert.equal((await sequenceOf(user, "left-from")).stats.unsubscribed, 1);

		// The provider names the other email later: the reader had already left, from the first one.
		await m.events.handleEmailEvent(providerEvent(user, { contact: reader.contact, message: { _id: otherId } }));
		assert.equal((await messageOf(user, otherId)).unsubscribedAt, undefined);
		assert.equal((await sequenceOf(user, "other")).stats.unsubscribed ?? 0, 0);
		assert.equal((await sequenceOf(user, "left-from")).stats.unsubscribed, 1);
	});

	test("a reader who left through another email first isn't credited again by the provider's event for a sequence email", async () => {
		const user = await customer("unsub-elsewhere");
		const [reader] = await readersOfSequence(user, "elsewhere", ["reader@unsub-elsewhere.example.org"]);
		const { insertedId: campaignId } = await m.Campaign.collection.insertOne({
			accountId: user.accountId,
			newsletterId: reader.contact.newsletterId,
			subject: "A later issue",
			status: "sent",
			startedAt: new Date(Date.now() + 60_000),
			stats: { sent: 1, unsubscribed: 0 },
		});
		await otherEmail(user, reader.contact, "campaign", { campaignId, sentAt: new Date(Date.now() + 60_000) });
		await clickUnsubscribe(reader.contact);
		assert.equal((await m.Campaign.findOne({ accountId: user.accountId, _id: campaignId }).lean()).stats.unsubscribed, 1);
		assert.equal(await enrollmentStatus(user, reader.contact), "cancelled");

		await m.events.handleEmailEvent(providerEvent(user, reader));
		assert.equal((await messageOf(user, reader.message._id)).unsubscribedAt, undefined);
		assert.equal((await sequenceOf(user, "elsewhere")).stats.unsubscribed, 0);
	});

	test("the link: a count lost after the mark is put right by the sequence's next unsubscribe", async () => {
		const user = await customer("unsub-link-fails");
		const [first, second] = await readersOfSequence(user, "linked", ["first@unsub-link-fails.example.org", "second@unsub-link-fails.example.org"]);

		const restore = failNextCall(m.Sequence, "findOneAndUpdate", "lost counter write");
		try {
			// The route answers 200 whatever the credit does, as upstream's does for a campaign's.
			await clickUnsubscribe(first.contact);
		} finally {
			restore();
		}
		assert.ok((await messageOf(user, first.message._id)).unsubscribedAt);
		assert.equal(await enrollmentStatus(user, first.contact), "cancelled");
		assert.equal((await sequenceOf(user, "linked")).stats.unsubscribed, 0);

		await clickUnsubscribe(second.contact);
		assert.equal((await sequenceOf(user, "linked")).stats.unsubscribed, 2);
	});
});
