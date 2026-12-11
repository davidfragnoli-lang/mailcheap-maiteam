import "server-only";
import { commitPlannedState, planHandoffRelease, planProviderHandoff } from "@/lib/maiteam/sequence-handoff";
import { getCampaignRateProblem } from "@/lib/sending-rules";
import Contact from "@/models/Contact";
import Enrollment from "@/models/Enrollment";
import Message from "@/models/Message";
import Sequence from "@/models/Sequence";

// maiteam (PATCHES.md P6): what upstream's batch (lib/sending.js) and its email events (lib/email-events.js) call for a
// sequence email, kind "sequence". The email itself takes upstream's path whole: account checks, suppression, global
// suppression, contact status, SENDING_ENABLED, then deliver() and maiteam's send gates (lib/maiteam/send-gate.js).

export const SEQUENCE_KIND = "sequence";
export const CANCELLED_BEFORE_HANDOFF = "Cancelled before the provider call";
// refused: Gmail refusing an email as likely unsolicited (upstream 281026b), which pauses a campaign at its own level.
// stats.unsubscribed (readers leaving from its emails, upstream e066296 pauses a campaign on them too) isn't counted up
// here: it is the number of the sequence's emails marked unsubscribed (reconcileSequenceUnsubscribes).
const SEQUENCE_STATS = new Set(["delivered", "bounced", "complained", "refused", "failed"]);

// One version of the enrollment at a time: every step write bumps __v, so a compare-and-swap that read an older one
// writes nothing and reads again.
export function enrollmentStore(accountId, enrollmentId) {
	return {
		read: () => Enrollment.findOne({ accountId, _id: enrollmentId }).lean(),
		async compareAndSwap(current, next) {
			if (!current?._id) return false;
			const { matchedCount } = await Enrollment.updateOne(
				{ accountId, _id: enrollmentId, __v: current.__v ?? 0 },
				{ $set: { status: next.status, steps: next.steps }, $inc: { __v: 1 } }
			);
			return matchedCount === 1;
		},
	};
}

// The sequences a batch's sequence emails belong to, by id, so their content comes from the step (getMessageContent).
export async function findMessageSequences(accountId, messages) {
	const ids = [...new Set(messages.filter(({ kind }) => kind === SEQUENCE_KIND).map(({ sequenceId }) => String(sequenceId)))];
	if (ids.length === 0) return new Map();
	const sequences = await Sequence.find({ accountId, _id: { $in: ids } }).lean();
	return new Map(sequences.map((sequence) => [String(sequence._id), sequence]));
}

// Right before deliver(): this send takes the provider call for the step, unless the enrollment was cancelled or the
// step isn't the one authorized (the email is skipped), or its sequence was paused since (the email waits, queued, for
// the sequence to start again). Either way nothing is handed off.
// `sequence` was read when the batch fetched content, so a pause (the owner's, or the automatic one on bad rates) can
// land after it. The claim is persisted first and the sequence is read again after it: either that read sees the
// pause and the claim is given back, or the pause landed later and finds this step in flight (pauseSequence reports
// it). No order of the two lets a send start after a pause has returned.
export async function claimSequenceHandoff(message, sequence) {
	const { accountId } = message;
	const claimable = { accountId, _id: message._id, status: "sent", sentAt: null };
	const skip = () => Message.updateOne(claimable, { $set: { status: "skipped", error: CANCELLED_BEFORE_HANDOFF } });
	if (sequence?.status !== "active") {
		await Message.updateOne(claimable, { $set: { status: "queued" } });
		return false;
	}
	const store = enrollmentStore(accountId, message.enrollmentId);
	const claimed = await commitPlannedState(store, (state) => planProviderHandoff(state, { position: message.stepPosition }));
	if (!claimed.ok) {
		await skip();
		return false;
	}
	const persisted = await Sequence.findOne({ accountId, _id: message.sequenceId ?? sequence._id }).select({ status: 1 }).lean();
	if (persisted?.status === "active") return true;
	const released = await commitPlannedState(store, (state) => planHandoffRelease(state, { position: message.stepPosition }));
	if (released.ok) await Message.updateOne(claimable, { $set: { status: "queued" } });
	else await skip();
	return false;
}

// Upstream 8eaae67's pause reason ends with the hold level, where an admin looks at a campaign before the rest goes
// out. A sequence is never held for an admin: it pauses for its owner at every level, so the reason stops before it.
const CAMPAIGN_HOLD_CLAUSE = /: at [^:]*, a person at mailcheap takes a look before the rest goes out\.$/;

// A sequence keeps its own delivered, bounced and complained counts, and pauses on upstream's campaign rate levels: a
// bad list stops its welcome series as it would stop a campaign. The account-wide checks still count these emails
// (lib/account-health.js).
export async function recordSequenceStats(message, increments) {
	if (message.kind !== SEQUENCE_KIND || !message.sequenceId) return;
	const inc = Object.fromEntries(
		Object.entries(increments)
			.filter(([key]) => SEQUENCE_STATS.has(key.replace(/^stats\./, "")))
			.map(([key, value]) => [`stats.${key.replace(/^stats\./, "")}`, value])
	);
	if (Object.keys(inc).length === 0) return;
	await updateSequenceStats({ accountId: message.accountId, _id: message.sequenceId }, { $inc: inc });
}

// Every write to a sequence's counts ends here: the rates are judged on what the sequence then holds, so a pause that a
// failed write missed is judged again on the sequence's next one.
async function updateSequenceStats(filter, update) {
	const sequence = await Sequence.findOneAndUpdate(filter, update, { returnDocument: "after" }).select({ status: 1, stats: 1 }).lean();
	const problem = sequence?.status === "active" ? getCampaignRateProblem(sequence.stats) : null;
	if (problem) {
		const pauseReason = problem.reason.replaceAll("campaign", "sequence").replace(CAMPAIGN_HOLD_CLAUSE, ".");
		await Sequence.updateOne({ ...filter, status: "active" }, { $set: { status: "paused", pauseReason } });
	}
}

// An unsubscribe link doesn't carry the email it came from, so upstream credits the latest campaign sent to the reader,
// or its automation email when that came after (creditAutomationUnsubscribe). A welcome-series email that came after
// both is the one they left from: it counts for its sequence, once per email, and the campaign isn't credited.
// Latest by when it went out, not by when it was made: a step's email keeps its Message across retries and can wait
// on the gates, so one queued first can go out after a campaign's made later. The newer id breaks a tie.
export async function creditSequenceUnsubscribe({ accountId, contactId, newsletterId, at }) {
	const latest = await Message.findOne({
		accountId,
		...(newsletterId && { newsletterId }),
		contactId,
		kind: { $in: ["campaign", "automation", SEQUENCE_KIND] },
		sentAt: { $ne: null },
	})
		.sort({ sentAt: -1, _id: -1 })
		.select({ accountId: 1, kind: 1, sequenceId: 1 })
		.lean();
	if (latest?.kind !== SEQUENCE_KIND) return false;
	await markSequenceEmailUnsubscribed(latest, at);
	await reconcileSequenceUnsubscribes(latest);
	return true;
}

// The record of a reader leaving from a sequence email: one mark on that email (Message.unsubscribedAt), kept at its
// first time. Marking it again changes nothing. It also puts the unsubscribe into the account's week
// (lib/account-health.js counts kind sequence).
export async function markSequenceEmailUnsubscribed(message, at) {
	if (message?.kind !== SEQUENCE_KIND) return;
	await Message.updateOne({ accountId: message.accountId, _id: message._id }, { $min: { unsubscribedAt: at } }, { timestamps: false });
}

// The provider's unsubscribe names the email it came from. For a sequence email, the contact's move records that email
// on its status change (Contact.statusChanges[].messageId), in the same write, so whether this event moved the reader
// is never lost with a later write.
export function providerUnsubscribeDetails(message) {
	return message?.kind === SEQUENCE_KIND ? { messageId: message._id } : {};
}

// On a delivery of the provider's event whose move is already made (a retry), when the reader left from this sequence
// email: the time of that move, read from their status change, or null. A reader who left through another email first
// (the link, the mail app's button, or the provider naming another email) has no change naming this one, so a later
// event for it is never credited. Only while they are still unsubscribed: one who came back isn't touched.
export async function findProviderUnsubscribe(message) {
	if (message?.kind !== SEQUENCE_KIND || !message.contactId) return null;
	const contact = await Contact.findOne({
		accountId: message.accountId,
		_id: message.contactId,
		status: "unsubscribed",
		statusChanges: { $elemMatch: { to: "unsubscribed", via: "provider", messageId: message._id } },
	})
		.select({ "statusChanges.$": 1 })
		.lean();
	return contact?.statusChanges?.[0]?.at ?? null;
}

// A sequence's unsubscribe count is how many of its emails are marked, not a running sum: each call counts the marks
// again and keeps the larger number ($max, so a slower call that counted fewer can't lower it), then judges the rates.
// A call after a failed count or a failed pause puts both right, and no reader is counted twice.
export async function reconcileSequenceUnsubscribes(message) {
	if (message?.kind !== SEQUENCE_KIND || !message.sequenceId) return;
	const { accountId, sequenceId } = message;
	const marked = await Message.countDocuments({ accountId, kind: SEQUENCE_KIND, sequenceId, unsubscribedAt: { $type: "date" } });
	await updateSequenceStats({ accountId, _id: sequenceId }, { $max: { "stats.unsubscribed": marked } });
}
