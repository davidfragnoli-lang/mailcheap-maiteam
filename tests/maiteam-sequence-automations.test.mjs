import assert from "node:assert/strict";
import crypto from "node:crypto";
import { after, before, beforeEach, describe, test } from "node:test";
import { activate, as, callApi, catchRedirect, confirmFromPage, form, signIn, startTestApp } from "./helpers/app.mjs";
import { flushAfter } from "./stubs/next-server.mjs";
import { disableSignupProtection } from "./stubs/maiteam-signup-protection.mjs";
import { signWaitlistBody } from "../lib/maiteam/waitlist-webhook.js";

// maiteam (PATCHES.md P6, QA r12 on FRA-25999): a welcome sequence replaces the newsletter's saved welcome email, not
// upstream's automations. A signup that names a sequence enters the newsletter's joined automations, and those of the tags
// it joined with, exactly when the same signup without one does: an active signup at once, a pending one at the click
// that confirms it, through add_contact and the waitlist webhook. Nobody enters before they confirm, a repeated click
// enters nobody twice, and no welcome email goes next to a sequence. Synthetic data, stubbed providers; nothing leaves
// the process.

const SECRET = "synthetic-test-secret-at-least-32-characters";
const ENV = { WAITLIST_WEBHOOK_PRODUCTS: "fortuna-de", WAITLIST_SECRET_FORTUNA_DE: SECRET };
const WELCOME = { enabled: true, subject: "Welcome aboard", markdown: "Thanks for joining." };
// A wait first: upstream turns the newsletter's welcome email off when a joined automation's first email goes at once.
const FOLLOW_UP = [
	{ type: "wait", amount: 1, unit: "days" },
	{ type: "email", subject: "Follow-up", content: "<p>Hello again</p>" },
];
let app;
let m;
let nextEvent = 0;

before(async () => {
	app = await startTestApp(ENV);
	m = {
		apiKeys: await import("../app/(app)/api-keys/actions.js"),
		newsletters: await import("../app/(app)/newsletters/actions.js"),
		confirmation: await import("../lib/confirmation.js"),
		waitlistRoute: await import("../app/api/webhooks/waitlist/[product]/route.js"),
		replay: await import("../lib/maiteam/webhook-replay-store.js"),
		Automation: (await import("../models/Automation.js")).default,
		AutomationRun: (await import("../models/AutomationRun.js")).default,
		Contact: (await import("../models/Contact.js")).default,
		Enrollment: (await import("../models/Enrollment.js")).default,
		Message: (await import("../models/Message.js")).default,
		Newsletter: (await import("../models/Newsletter.js")).default,
	};
});

after(() => app?.stop());

beforeEach(() => {
	m.replay.setReplayStoreForTests(memoryReplayStore());
	disableSignupProtection();
});

// An account whose newsletter has a live joined automation, a live automation for the tag `tag`, and an active sequence
// `welcome`.
async function customer(slug, { tag = "vip", ...newsletterFields } = {}) {
	const user = await signIn(`${slug}@example.com`);
	await activate(user);
	const url = await as(user, () =>
		catchRedirect(m.newsletters.saveNewsletter(null, form({ name: `${slug} news`, slug, fromEmail: `hello@${slug}.mailcheapmail.com`, postalAddress: "1 Main St, Paris" })))
	);
	user.newsletterId = url.split("/").at(-1);
	user.slug = slug;
	await m.Newsletter.updateOne({ accountId: user.accountId, _id: user.newsletterId }, { $set: { welcome: WELCOME, ...newsletterFields } });
	user.key = (await as(user, () => m.apiKeys.createApiKey(null, form({ name: "Site", level: "full" })))).key;
	user.joined = await liveAutomation(user, { name: "Joined" });
	user.tagged = await liveAutomation(user, { name: "Tagged", trigger: { type: "tagged", tag } });
	const sequence = await callApi("POST", "/api/v1/sequences", {
		key: user.key,
		body: { newsletter: user.newsletterId, name: "Welcome", slug: "welcome", status: "active", steps: [{ delayDays: 1, subject: "Day one", markdown: "Hello" }] },
	});
	assert.equal(sequence.status, 201, JSON.stringify(sequence.body));
	const stored = await m.Newsletter.findOne({ accountId: user.accountId, _id: user.newsletterId }).lean();
	assert.equal(stored.welcome.enabled, true, "the saved welcome email stays on beside the automations");
	return user;
}

async function liveAutomation(user, body) {
	const created = await callApi("POST", "/api/v1/automations", { key: user.key, body: { newsletter: user.newsletterId, steps: FOLLOW_UP, ...body } });
	assert.equal(created.status, 201, JSON.stringify(created.body));
	const turned = await callApi("POST", `/api/v1/automations/${created.body.id}/on`, { key: user.key });
	assert.equal(turned.status, 200, JSON.stringify(turned.body));
	return created.body.id;
}

async function signUp(user, email, extra = {}) {
	const response = await callApi("POST", "/api/v1/contacts", { key: user.key, body: { newsletter: user.newsletterId, email, ...extra } });
	assert.ok([200, 201].includes(response.status), JSON.stringify(response.body));
	await flushAfter();
	return response.body;
}

async function click(user, email) {
	const contact = await m.Contact.findOne({ accountId: user.accountId, email }).lean();
	const answer = await confirmFromPage(m.confirmation.createConfirmToken({ contactId: contact._id, newsletterId: contact.newsletterId }));
	assert.deepEqual(answer.body, { ok: true });
	await flushAfter();
}

// The automations a contact is in, by name of the user's automation, with the trigger that put them there.
async function runsOf(user, email) {
	const contact = await m.Contact.findOne({ accountId: user.accountId, email }).lean();
	const runs = await m.AutomationRun.find({ accountId: user.accountId, contactId: contact._id }).lean();
	const names = { [user.joined]: "joined", [user.tagged]: "tagged" };
	return runs.map((run) => `${names[String(run.automationId)]}:${run.trigger}`).sort();
}

async function entered(user) {
	const automations = await m.Automation.find({ accountId: user.accountId }).lean();
	return Object.fromEntries(automations.map((automation) => [automation.name.toLowerCase(), automation.stats?.entered ?? 0]));
}

async function welcomesTo(user) {
	return (await m.Message.find({ accountId: user.accountId, kind: "welcome" }).lean()).map(({ email }) => email).sort();
}

async function enrollmentStatus(user, email) {
	const contact = await m.Contact.findOne({ accountId: user.accountId, email }).lean();
	return (await m.Enrollment.findOne({ accountId: user.accountId, contactId: contact._id }).lean())?.status ?? null;
}

describe("maiteam sequences beside upstream's automations", () => {
	test("an active signup with a sequence enters the joined and tag automations at once, with no welcome email", async () => {
		const user = await customer("seqauto-active");
		const inSeries = "series@seqauto-active.example.org";
		const plain = "plain@seqauto-active.example.org";
		assert.equal((await signUp(user, inSeries, { sequence: "welcome", tags: ["vip"] })).status, "active");
		assert.equal((await signUp(user, plain, { tags: ["vip"] })).status, "active");

		assert.deepEqual(await runsOf(user, plain), ["joined:joined", "tagged:tagged"], "the control without a sequence");
		assert.deepEqual(await runsOf(user, inSeries), ["joined:joined", "tagged:tagged"], "the same automations next to a sequence");
		assert.equal(await enrollmentStatus(user, inSeries), "active");
		assert.deepEqual(await welcomesTo(user), [plain], "the sequence replaces the welcome email");

		// Signing up again changes nothing: they are in each automation once, and still get no welcome email.
		assert.equal((await signUp(user, inSeries, { sequence: "welcome", tags: ["vip"] })).created, false);
		assert.deepEqual(await runsOf(user, inSeries), ["joined:joined", "tagged:tagged"]);
		assert.deepEqual(await entered(user), { joined: 2, tagged: 2 });
		assert.deepEqual(await welcomesTo(user), [plain]);
	});

	test("a pending signup with a sequence enters nobody before its click, then each automation once, however often it's clicked", async () => {
		const user = await customer("seqauto-pending", { requireConfirmation: true });
		const inSeries = "series@seqauto-pending.example.org";
		const plain = "plain@seqauto-pending.example.org";
		assert.equal((await signUp(user, inSeries, { sequence: "welcome", tags: ["vip"] })).status, "pending");
		assert.equal((await signUp(user, plain, { tags: ["vip"] })).status, "pending");
		assert.deepEqual(await runsOf(user, inSeries), [], "no automation before consent");
		assert.deepEqual(await runsOf(user, plain), []);
		assert.equal(await enrollmentStatus(user, inSeries), "awaiting_confirmation");

		await click(user, plain);
		await click(user, inSeries);
		assert.deepEqual(await runsOf(user, plain), ["joined:joined", "tagged:tagged"], "the control after its click");
		assert.deepEqual(await runsOf(user, inSeries), ["joined:joined", "tagged:tagged"], "the same automations next to a sequence");
		assert.equal(await enrollmentStatus(user, inSeries), "active");

		await click(user, inSeries);
		await click(user, inSeries);
		assert.deepEqual(await runsOf(user, inSeries), ["joined:joined", "tagged:tagged"], "a repeated click enters nobody twice");
		assert.deepEqual(await entered(user), { joined: 2, tagged: 2 });
		const kinds = (await m.Message.find({ accountId: user.accountId, email: inSeries }).lean()).map(({ kind }) => kind);
		assert.deepEqual(kinds, ["confirmation"], "the confirmation was their one email, as upstream's");
	});

	test("a returning contact's click: the welcome email goes only without a sequence, the automations to both", async () => {
		const user = await customer("seqauto-return", { requireConfirmation: true });
		const inSeries = "series@seqauto-return.example.org";
		const plain = "plain@seqauto-return.example.org";
		await signUp(user, inSeries, { sequence: "welcome" });
		await signUp(user, plain);
		// Upstream sends a welcome after a click only where new signups don't confirm (a returning contact confirms by email).
		await m.Newsletter.updateOne({ accountId: user.accountId, _id: user.newsletterId }, { $set: { requireConfirmation: false } });
		await click(user, inSeries);
		await click(user, plain);
		await click(user, inSeries);

		assert.deepEqual(await welcomesTo(user), [plain], "no welcome email next to a sequence, repeated click included");
		assert.deepEqual(await runsOf(user, inSeries), ["joined:joined"]);
		assert.deepEqual(await runsOf(user, plain), ["joined:joined"]);
		assert.deepEqual(await entered(user), { joined: 2, tagged: 0 });
	});

	test("a waitlist signup enters the joined and waitlist-tag automations at its confirmation click, not before", async () => {
		// fortuna-de's product: the list fortuna-waitlist-de, the sequence welcome and the tag waitlist (P14).
		const user = await customer("fortuna-waitlist-de", { tag: "waitlist", requireConfirmation: true });
		const email = "warteliste@seqauto.example.org";
		const response = await deliver("fortuna-de", email);
		assert.equal(response.status, 201, JSON.stringify(response.body));
		assert.equal(response.body.status, "pending");
		assert.equal(await enrollmentStatus(user, email), "awaiting_confirmation");
		assert.deepEqual(await runsOf(user, email), [], "no automation before consent");

		await click(user, email);
		await click(user, email);
		assert.equal(await enrollmentStatus(user, email), "active");
		assert.deepEqual(await runsOf(user, email), ["joined:joined", "tagged:tagged"]);
		assert.deepEqual(await entered(user), { joined: 1, tagged: 1 });
		assert.deepEqual(await welcomesTo(user), []);
	});

	test("while sending is off, a signup with a sequence enters the same automations as one without", async () => {
		const user = await customer("seqauto-off");
		const inSeries = "series@seqauto-off.example.org";
		const plain = "plain@seqauto-off.example.org";
		const previous = process.env.SENDING_ENABLED;
		process.env.SENDING_ENABLED = "false";
		try {
			await signUp(user, inSeries, { sequence: "welcome", tags: ["vip"] });
			await signUp(user, plain, { tags: ["vip"] });
		} finally {
			process.env.SENDING_ENABLED = previous;
		}
		assert.deepEqual(await runsOf(user, inSeries), await runsOf(user, plain), "upstream's own condition decides, not the sequence");
	});
});

async function deliver(product, email) {
	const rawBody = JSON.stringify({ eventId: `evt-seqauto-${String(++nextEvent).padStart(6, "0")}`, product, email });
	const timestamp = String(Date.now());
	const request = new Request(`http://localhost:3000/api/webhooks/waitlist/${product}`, {
		method: "POST",
		headers: { "content-type": "application/json", "x-waitlist-timestamp": timestamp, "x-waitlist-signature": signWaitlistBody({ secret: SECRET, timestamp, product, rawBody }) },
		body: rawBody,
	});
	const response = await m.waitlistRoute.POST(request, { params: Promise.resolve({ product }) });
	await flushAfter();
	return { status: response.status, body: await response.json() };
}

function memoryReplayStore() {
	const keys = new Map();
	return {
		async claim({ product, eventId, hash }) {
			const key = `${product}:${eventId}`;
			if (keys.has(key)) return { claimed: false, state: "done", sameBody: keys.get(key) === `d:${hash}` };
			const claim = `p:${hash}:${crypto.randomBytes(6).toString("hex")}`;
			keys.set(key, claim);
			return { claimed: true, claim };
		},
		async complete({ product, eventId, hash, claim }) {
			const key = `${product}:${eventId}`;
			if (keys.get(key) !== claim) return false;
			keys.set(key, `d:${hash}`);
			return true;
		},
		async release({ product, eventId, claim }) {
			const key = `${product}:${eventId}`;
			if (keys.get(key) === claim) keys.delete(key);
		},
	};
}
