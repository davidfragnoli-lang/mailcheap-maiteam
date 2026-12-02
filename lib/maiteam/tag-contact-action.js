import "server-only";
import * as z from "zod";
import { scoped, scopedNewsletter } from "@/lib/account-scope";
import { defineAction } from "@/lib/actions/define-action";
import { actionError } from "@/lib/actions/errors";
import { findNewsletter, tagInput } from "@/lib/actions/shared";
import { MAX_CHANGED_TAGS, cleanTags } from "@/lib/contact-fields";
import { cancelEnrollmentById } from "@/lib/maiteam/sequence-store";
import { normalizeEmail } from "@/lib/validation";
import Contact from "@/models/Contact";
import Enrollment from "@/models/Enrollment";
import Sequence from "@/models/Sequence";

// maiteam (PATCHES.md P20, QI-29001): an app tells mailcheap what a contact it already has did there, here a fortuna
// waitlist reader opening a fortuna account. One call tags that contact and ends its open enrollments in the named
// sequences. It never adds a contact, never changes a status, reads nothing beyond whether the address is on that
// newsletter (add_contact's created already says as much) and sends nothing. permission "tagging" opens it to tagging only
// keys, which run nothing else, and to full keys; a signups only key never runs it (canKeyUse). Registered in
// lib/actions/registry.js.

const OPEN_ENROLLMENT = ["awaiting_confirmation", "active"];
const MAX_ENDED_SEQUENCES = 5;

// Each tag is upstream's tagInput, so the schema declares the contact tag limit as every tags input does (8eaae67).
const tagsInput = z
	.array(tagInput)
	.min(1)
	.max(MAX_CHANGED_TAGS)
	.describe(`Tags to add, ${MAX_CHANGED_TAGS} at most, keeping the ones the contact has. Tags are lowercase, no commas.`);
const endSequencesInput = z
	.array(z.string().trim().min(1).max(40))
	.max(MAX_ENDED_SEQUENCES)
	.optional()
	.describe(
		`Slugs of the newsletter's sequences the contact leaves, ${MAX_ENDED_SEQUENCES} at most: their open enrollment in each is cancelled, as cancel_enrollment does. Other sequences go on.`
	);

function readTags(tags) {
	const cleaned = cleanTags(tags);
	if (cleaned.length !== tags.length) throw actionError("validation_failed", "tags: each is 40 characters at most, without commas, and listed once");
	return cleaned;
}

export const tagKnownContact = defineAction({
	name: "tag_known_contact",
	title: "Tag a known contact",
	group: "Contacts",
	description:
		"Tags one contact a newsletter already has, by its address, and can take it out of some of the newsletter's sequences. It never adds a contact, changes a status or sends an email: an address the newsletter doesn't have answers found false and nothing changes. For your app to tell mailcheap what a subscriber did there, like opening an account. Works with tagging only keys, which can do nothing else. Calling it again changes nothing more.",
	http: { method: "POST", path: "/contacts/tag-known" },
	permission: "tagging",
	destructive: true,
	idempotent: true,
	rateLimit: { limit: 600, window: "1 h" },
	example: { newsletter: "weekly", email: "jane@example.com", tags: ["customer"], endSequences: ["welcome"] },
	input: z.object({
		newsletter: z.string().trim().min(1).max(100).describe("The newsletter's ID or slug"),
		email: z.string().trim().max(320).describe("The contact's email address"),
		tags: tagsInput,
		endSequences: endSequencesInput,
	}),
	output: z.object({
		found: z.boolean().describe("False when the newsletter has no contact with this address: nothing changed"),
		tagsAdded: z.array(z.string()).describe("The tags the contact didn't have yet"),
		enrollmentsEnded: z.number().int().describe("Open enrollments cancelled by this call"),
		inFlight: z.number().int().describe("Of those, steps already handed to the email provider, which still arrive"),
		unknownSequences: z.array(z.string()).describe("Slugs of endSequences the newsletter has no sequence for"),
	}),
	handler: async ({ account, input }) => {
		const email = normalizeEmail(input.email);
		if (!email) throw actionError("validation_failed", "email is invalid");
		const tags = readTags(input.tags);
		const slugs = [...new Set((input.endSequences ?? []).map((slug) => slug.toLowerCase()))];
		const newsletter = await findNewsletter(account, input.newsletter, { _id: 1 });

		const contact = await Contact.findOne(scopedNewsletter(account, { newsletterId: newsletter._id, email })).select({ _id: 1, tags: 1 }).lean();
		if (!contact) return { found: false, tagsAdded: [], enrollmentsEnded: 0, inFlight: 0, unknownSequences: [] };

		const tagsAdded = tags.filter((tag) => !(contact.tags ?? []).includes(tag));
		if (tagsAdded.length > 0) await Contact.updateOne(scoped(account, { _id: contact._id }), { $addToSet: { tags: { $each: tagsAdded } } });

		const sequences = slugs.length
			? await Sequence.find(scoped(account, { newsletterId: newsletter._id, slug: { $in: slugs } })).select({ _id: 1, slug: 1 }).lean()
			: [];
		const unknownSequences = slugs.filter((slug) => !sequences.some((sequence) => sequence.slug === slug));
		const open = sequences.length
			? await Enrollment.find(
					scoped(account, { contactId: contact._id, sequenceId: { $in: sequences.map(({ _id }) => _id) }, status: { $in: OPEN_ENROLLMENT } })
				)
					.select({ _id: 1 })
					.lean()
			: [];
		let enrollmentsEnded = 0;
		let inFlight = 0;
		for (const { _id } of open) {
			// The same transition cancel_enrollment makes: a step already in flight still arrives, nothing after it does.
			const result = await cancelEnrollmentById({ accountId: account._id, enrollmentId: _id });
			if (!result.ok && !result.inFlight) continue;
			enrollmentsEnded += 1;
			if (result.inFlight) inFlight += 1;
		}
		return { found: true, tagsAdded, enrollmentsEnded, inFlight, unknownSequences };
	},
});

export const tagActions = [tagKnownContact];
