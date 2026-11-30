import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import * as z from "zod";
import { activate, anonymous, as, callApi, catchRedirect, form, signIn, startTestApp } from "./helpers/app.mjs";

// maiteam (PATCHES.md P20; QI-29001): a tagging only key, for fortuna. When a fortuna waitlist reader opens a fortuna
// account, fortuna tags that contact `user` and ends its `welcome` enrollment, keeping every other sequence. The key runs
// tag_known_contact and nothing else; the action never adds a contact, changes a status or sends.
let app;
let m;
let owner;
let stranger;
let nextId = 0;

async function customer(slug) {
	const user = await signIn(`${slug}@example.com`);
	await activate(user);
	const url = await as(user, () =>
		catchRedirect(
			m.newsletters.saveNewsletter(
				null,
				form({ name: `${slug} news`, slug, fromName: "David", fromEmail: `hello@${slug}.mailcheapmail.com`, postalAddress: "1 Main St, Paris" })
			)
		)
	);
	user.newsletterId = url.split("/").at(-1);
	user.slug = slug;
	user.fullKey = (await as(user, () => m.apiKeys.createApiKey(null, form({ name: "Agent", level: "full" })))).key;
	user.signupsKey = (await as(user, () => m.apiKeys.createApiKey(null, form({ name: "Site", level: "signups" })))).key;
	user.readKey = (await as(user, () => m.apiKeys.createApiKey(null, form({ name: "Console", level: "read" })))).key;
	const created = await as(user, () => m.apiKeys.createApiKey(null, form({ name: "fortuna accounts", level: "tagging" })));
	assert.equal(created.level, "tagging", "the dashboard makes tagging only keys");
	user.taggingKey = created.key;
	user.sequences = {};
	for (const slugOf of ["welcome", "answer"]) {
		const sequence = await callApi("POST", "/api/v1/sequences", {
			key: user.fullKey,
			body: { newsletter: slug, name: slugOf, slug: slugOf, steps: [{ delayDays: 1, subject: `${slugOf} 1`, markdown: "One." }, { delayDays: 3, subject: `${slugOf} 2`, markdown: "Two." }] },
		});
		assert.equal(sequence.status, 201, JSON.stringify(sequence.body));
		user.sequences[slugOf] = sequence.body.id;
	}
	return user;
}

// A contact on the owner's list, with an enrollment in each named sequence: steps as the step jobs leave them.
async function reader(user, email, { status = "active", tags = ["waitlist"], enrolled = { welcome: "active" } } = {}) {
	const contact = await m.Contact.create({ accountId: user.accountId, newsletterId: user.newsletterId, email, status, tags });
	const enrollments = {};
	for (const [slug, enrollmentStatus] of Object.entries(enrolled)) {
		enrollments[slug] = await m.Enrollment.create({
			accountId: user.accountId,
			sequenceId: user.sequences[slug],
			newsletterId: user.newsletterId,
			contactId: contact._id,
			email,
			status: enrollmentStatus,
			enrolledAt: new Date(),
			steps: [
				{ position: 1, status: enrollmentStatus === "active" ? "sent" : "pending" },
				{ position: 2, status: enrollmentStatus === "active" ? "scheduled" : "pending" },
			],
		});
	}
	return { contact, enrollments };
}

const tagKnown = (key, body) => callApi("POST", "/api/v1/contacts/tag-known", { key, body });
const enrollment = (user, id) => m.Enrollment.findOne({ accountId: user.accountId, _id: id }).lean();
const contactOf = (user, email) => m.Contact.findOne({ accountId: user.accountId, newsletterId: user.newsletterId, email }).lean();

async function mcp(key, method, params = {}) {
	const request = new Request("http://localhost:3000/mcp", {
		method: "POST",
		headers: {
			"content-type": "application/json",
			accept: "application/json, text/event-stream",
			...(method !== "initialize" && { "mcp-protocol-version": "2025-06-18" }),
			authorization: `Bearer ${key}`,
		},
		body: JSON.stringify({ jsonrpc: "2.0", method, params, id: ++nextId }),
	});
	const response = await anonymous(() => m.mcpRoute.POST(request));
	const text = await response.text();
	const data = text.split("\n").find((line) => line.startsWith("data: "));
	return data ? JSON.parse(data.slice(6)) : JSON.parse(text);
}

function pathOf(action) {
	return `/api/v1${action.http.path.replace(/\{[a-zA-Z]+\}/g, "0123456789abcdef01234567")}`;
}

before(async () => {
	app = await startTestApp();
	m = {
		mcpRoute: await import("../app/mcp/route.js"),
		newsletters: await import("../app/(app)/newsletters/actions.js"),
		apiKeys: await import("../app/(app)/api-keys/actions.js"),
		registry: await import("../lib/actions/registry.js"),
		defineAction: await import("../lib/actions/define-action.js"),
		tokens: await import("../lib/api-key-tokens.js"),
		ApiKey: (await import("../models/ApiKey.js")).default,
		Contact: (await import("../models/Contact.js")).default,
		Enrollment: (await import("../models/Enrollment.js")).default,
		Message: (await import("../models/Message.js")).default,
	};
	owner = await customer("tag-owner");
	stranger = await customer("tag-stranger");
});

after(() => app?.stop());

describe("the tagging level", () => {
	test("a tagging key is stored as tagging; unknown and old levels stay signups only", () => {
		assert.equal(m.tokens.getKeyLevel({ level: "tagging" }), "tagging");
		assert.equal(m.tokens.getKeyLevel({ level: "TAGGING" }), "signups");
		assert.equal(m.tokens.getKeyLevel({ level: "read" }), "read");
		assert.equal(m.tokens.getKeyLevel({}), "signups");
	});

	test("it opens tag_known_contact alone; signups and read keys never run it, full keys do", () => {
		const { canKeyUse } = m.defineAction;
		const allowed = m.registry.ACTIONS.filter((action) => canKeyUse("tagging", action)).map(({ name }) => name);
		assert.deepEqual(allowed, ["tag_known_contact"]);
		const action = m.registry.getAction("tag_known_contact");
		assert.equal(canKeyUse("full", action), true);
		assert.equal(canKeyUse("signups", action), false);
		assert.equal(canKeyUse("read", action), false);
		// The signups level is unchanged: still add_contact alone.
		assert.deepEqual(m.registry.ACTIONS.filter((each) => canKeyUse("signups", each)).map(({ name }) => name), ["add_contact"]);
	});

	test("only a tagging permission opens an action to it", () => {
		const { canKeyUse, defineAction } = m.defineAction;
		const thing = {
			name: "do_thing",
			title: "Do a thing",
			description: "Does a thing.",
			group: "Things",
			http: { method: "POST", path: "/things" },
			input: z.object({}),
			output: z.object({}),
			handler: async () => ({}),
		};
		assert.equal(canKeyUse("tagging", defineAction(thing)), false, "a full access action");
		assert.equal(canKeyUse("tagging", defineAction({ ...thing, permission: "signups" })), false, "a signups action");
		assert.equal(canKeyUse("tagging", defineAction({ ...thing, readOnly: true, http: { method: "GET", path: "/things" } })), false, "a read");
		assert.equal(canKeyUse("tagging", defineAction({ ...thing, permission: "tagging" })), true);
		assert.throws(() => defineAction({ ...thing, permission: "read" }), /permission must be one of/);
	});
});

describe("a tagging key calling anything else", () => {
	test("every other action answers 403 over REST, before it reads its input", async () => {
		const refused = m.registry.ACTIONS.filter((action) => action.name !== "tag_known_contact");
		assert.ok(refused.length > 40);
		for (const action of refused) {
			const response = await callApi(action.http.method, pathOf(action), {
				key: owner.taggingKey,
				...(action.http.method !== "GET" && action.http.method !== "DELETE" && { body: {} }),
			});
			assert.equal(response.status, 403, `${action.http.method} ${action.http.path}: ${JSON.stringify(response.body)}`);
			assert.equal(response.body.error.code, "forbidden");
			assert.match(response.body.error.message, /can only tag contacts a newsletter already has/);
		}
	});

	test("it can't add a contact, read one, cancel an enrollment by id or mint a key", async () => {
		const { enrollments } = await reader(owner, "kept@tag-owner.example.org");
		const contacts = await m.Contact.countDocuments({ accountId: owner.accountId });
		const keys = await m.ApiKey.countDocuments({ accountId: owner.accountId });
		const calls = [
			["POST", "/api/v1/contacts", { email: "new@tag-owner.example.org", newsletter: owner.slug }],
			["GET", "/api/v1/contacts?newsletter=tag-owner"],
			["GET", "/api/v1/contacts/kept@tag-owner.example.org"],
			["POST", `/api/v1/enrollments/${enrollments.welcome._id}/cancel`, {}],
			["POST", "/api/v1/contacts/tag", { contacts: ["kept@tag-owner.example.org"], tags: ["user"] }],
			["POST", "/api/v1/api-keys", { name: "Escalate", level: "full" }],
		];
		for (const [method, path, body] of calls) {
			const response = await callApi(method, path, { key: owner.taggingKey, ...(body && { body }) });
			assert.equal(response.status, 403, `${method} ${path}: ${JSON.stringify(response.body)}`);
		}
		assert.equal(await m.Contact.countDocuments({ accountId: owner.accountId }), contacts);
		assert.equal(await m.ApiKey.countDocuments({ accountId: owner.accountId }), keys);
		assert.equal((await enrollment(owner, enrollments.welcome._id)).status, "active");
		assert.deepEqual((await contactOf(owner, "kept@tag-owner.example.org")).tags, ["waitlist"]);
	});

	test("signups and read keys can't run tag_known_contact", async () => {
		await reader(owner, "other-keys@tag-owner.example.org");
		for (const key of [owner.signupsKey, owner.readKey]) {
			const response = await tagKnown(key, { newsletter: owner.slug, email: "other-keys@tag-owner.example.org", tags: ["user"], endSequences: ["welcome"] });
			assert.equal(response.status, 403, JSON.stringify(response.body));
		}
		assert.deepEqual((await contactOf(owner, "other-keys@tag-owner.example.org")).tags, ["waitlist"]);
	});

	test("over MCP it lists tag_known_contact alone", async () => {
		const listed = await mcp(owner.taggingKey, "tools/list");
		assert.deepEqual(listed.result.tools.map(({ name }) => name), ["tag_known_contact"]);
		const refused = await mcp(owner.taggingKey, "tools/call", { name: "list_contacts", arguments: {} });
		assert.match(refused.error?.message ?? refused.result?.content[0].text, /list_contacts/);
	});
});

describe("tag_known_contact", () => {
	test("a waitlist reader who opened an account: tagged user, out of welcome, still in answer, nothing sent", async () => {
		const email = "friend@tag-owner.example.org";
		const { contact, enrollments } = await reader(owner, email, { enrolled: { welcome: "active", answer: "active" } });
		const messages = await m.Message.countDocuments({ accountId: owner.accountId });

		const response = await tagKnown(owner.taggingKey, { newsletter: owner.slug, email: "Friend@Tag-Owner.example.org", tags: ["user"], endSequences: ["welcome"] });
		assert.equal(response.status, 200, JSON.stringify(response.body));
		assert.deepEqual(response.body, { found: true, tagsAdded: ["user"], enrollmentsEnded: 1, inFlight: 0, unknownSequences: [] });

		const after = await contactOf(owner, email);
		assert.deepEqual(after.tags, ["waitlist", "user"]);
		assert.equal(after.status, contact.status, "the status never changes");
		const welcome = await enrollment(owner, enrollments.welcome._id);
		assert.equal(welcome.status, "cancelled");
		assert.deepEqual(welcome.steps.map(({ status }) => status), ["sent", "cancelled"], "the sent step stays sent, the next one is cancelled");
		const answer = await enrollment(owner, enrollments.answer._id);
		assert.equal(answer.status, "active", "answer goes on");
		assert.deepEqual(answer.steps.map(({ status }) => status), ["sent", "scheduled"]);
		assert.equal(await m.Message.countDocuments({ accountId: owner.accountId }), messages, "no email is written");

		const again = await tagKnown(owner.taggingKey, { newsletter: owner.slug, email, tags: ["user"], endSequences: ["welcome"] });
		assert.equal(again.status, 200);
		assert.deepEqual(again.body, { found: true, tagsAdded: [], enrollmentsEnded: 0, inFlight: 0, unknownSequences: [] }, "a repeat changes nothing");
	});

	test("a pending reader's waiting enrollment is cancelled too, so the confirmation click starts nothing", async () => {
		const email = "pending@tag-owner.example.org";
		const { enrollments } = await reader(owner, email, { status: "pending", enrolled: { welcome: "awaiting_confirmation" } });
		const response = await tagKnown(owner.taggingKey, { newsletter: owner.slug, email, tags: ["user"], endSequences: ["welcome"] });
		assert.deepEqual(response.body, { found: true, tagsAdded: ["user"], enrollmentsEnded: 1, inFlight: 0, unknownSequences: [] });
		assert.equal((await enrollment(owner, enrollments.welcome._id)).status, "cancelled");
		assert.equal((await contactOf(owner, email)).status, "pending");
	});

	test("a queued step email is skipped with its enrollment", async () => {
		const email = "queued@tag-owner.example.org";
		const { contact, enrollments } = await reader(owner, email);
		await m.Enrollment.updateOne({ accountId: owner.accountId, _id: enrollments.welcome._id, "steps.position": 2 }, { $set: { "steps.$.status": "sending" } });
		const queued = await m.Message.create({
			accountId: owner.accountId,
			newsletterId: owner.newsletterId,
			contactId: contact._id,
			kind: "sequence",
			sequenceId: owner.sequences.welcome,
			enrollmentId: enrollments.welcome._id,
			stepPosition: 2,
			email,
			status: "queued",
		});
		const response = await tagKnown(owner.taggingKey, { newsletter: owner.slug, email, tags: ["user"], endSequences: ["welcome"] });
		assert.equal(response.body.enrollmentsEnded, 1);
		assert.equal((await m.Message.findOne({ accountId: owner.accountId, _id: queued._id }).lean()).status, "skipped");
	});

	test("an address the newsletter doesn't have: found false, no contact is made", async () => {
		const everyone = () => m.Contact.countDocuments({}).setOptions({ crossAccount: true });
		const contacts = await everyone();
		const response = await tagKnown(owner.taggingKey, { newsletter: owner.slug, email: "never-joined@tag-owner.example.org", tags: ["user"], endSequences: ["welcome"] });
		assert.equal(response.status, 200, JSON.stringify(response.body));
		assert.deepEqual(response.body, { found: false, tagsAdded: [], enrollmentsEnded: 0, inFlight: 0, unknownSequences: [] });
		assert.equal(await everyone(), contacts, "no account gets a contact");
		assert.equal(await contactOf(owner, "never-joined@tag-owner.example.org"), null);
	});

	test("a slug the newsletter has no sequence for is named back; the tag still lands", async () => {
		const email = "no-sequence@tag-owner.example.org";
		await reader(owner, email, { enrolled: {} });
		const response = await tagKnown(owner.taggingKey, { newsletter: owner.slug, email, tags: ["user"], endSequences: ["welcome", "nope"] });
		assert.deepEqual(response.body, { found: true, tagsAdded: ["user"], enrollmentsEnded: 0, inFlight: 0, unknownSequences: ["nope"] });
	});

	test("tags are checked, and the newsletter must be named", async () => {
		for (const tags of [["x".repeat(41)], ["user", "USER"]]) {
			const bad = await tagKnown(owner.taggingKey, { newsletter: owner.slug, email: "x@tag-owner.example.org", tags });
			assert.equal(bad.status, 400, JSON.stringify(bad.body));
		}
		const none = await tagKnown(owner.taggingKey, { newsletter: owner.slug, email: "x@tag-owner.example.org", tags: [] });
		assert.equal(none.status, 400);
		const noNewsletter = await tagKnown(owner.taggingKey, { email: "x@tag-owner.example.org", tags: ["user"] });
		assert.equal(noNewsletter.status, 400);
	});

	test("the key decides the account: another account's list and contact stay as they are", async () => {
		const email = "shared@example.org";
		const theirs = await reader(stranger, email, { enrolled: { welcome: "active" } });
		const response = await tagKnown(owner.taggingKey, { newsletter: stranger.slug, email, tags: ["user"], endSequences: ["welcome"] });
		assert.equal(response.status, 404, JSON.stringify(response.body));
		const byId = await tagKnown(owner.taggingKey, { newsletter: stranger.newsletterId, email, tags: ["user"], endSequences: ["welcome"] });
		assert.equal(byId.status, 404, JSON.stringify(byId.body));
		assert.deepEqual((await contactOf(stranger, email)).tags, ["waitlist"]);
		assert.equal((await enrollment(stranger, theirs.enrollments.welcome._id)).status, "active");
		// Same address on the owner's own list: only that one changes.
		await reader(owner, email, { enrolled: { welcome: "active" } });
		const own = await tagKnown(owner.taggingKey, { newsletter: owner.slug, email, tags: ["user"], endSequences: ["welcome"] });
		assert.equal(own.body.enrollmentsEnded, 1);
		assert.deepEqual((await contactOf(stranger, email)).tags, ["waitlist"]);
		assert.equal((await enrollment(stranger, theirs.enrollments.welcome._id)).status, "active");
	});

	test("a full key runs it too", async () => {
		const email = "full@tag-owner.example.org";
		await reader(owner, email);
		const response = await tagKnown(owner.fullKey, { newsletter: owner.slug, email, tags: ["user"], endSequences: ["welcome"] });
		assert.equal(response.status, 200, JSON.stringify(response.body));
		assert.equal(response.body.enrollmentsEnded, 1);
	});
});
