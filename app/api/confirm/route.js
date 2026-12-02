import { after } from "next/server";
import { isSendingEnabled } from "@/lib/config";
import { verifyConfirmToken } from "@/lib/confirmation";
import { confirmContact } from "@/lib/contacts";
import { readCountry } from "@/lib/countries";
import { connectDb } from "@/lib/db";
import { answerPage, describeOrigin, isFromPage, readLinkToken } from "@/lib/link-pages";
import { recordPendingAction } from "@/lib/maiteam/cutover";
import { activateAwaitingEnrollments } from "@/lib/maiteam/sequence-store";
import { enterSequenceSubscriber } from "@/lib/maiteam/sequence-subscriber";
import { findOpenNewsletter } from "@/lib/public-newsletters";
import { getClientIp, isRateLimited } from "@/lib/rate-limit";
import { queueSignupEmail } from "@/lib/signup-holds";

// People click from home and office networks; a shared one still fits several readers.
const PER_IP = { name: "confirm-ip", limit: 20, window: "10 m" };

// The confirm page's script (components/FormConfirm.jsx) posts its link's token here (lib/link-pages.js).
export async function POST(request) {
	if (!isFromPage(request.headers)) {
		console.warn(`[confirm] Refused a confirmation that didn't come from its page: ${describeOrigin(request.headers)}`);
		return answerPage({ error: "refused" }, 403);
	}
	if (await isRateLimited({ ...PER_IP, key: getClientIp(request.headers) })) return answerPage({ error: "busy" }, 429);
	const reference = verifyConfirmToken(await readLinkToken(request));
	if (!reference) return answerPage({ error: "invalid" }, 400);

	await connectDb();
	const newsletter = await findOpenNewsletter({ _id: reference.newsletterId });
	if (!newsletter) return answerPage({ error: "invalid" }, 400);
	const { contact, confirmed } = await confirmContact({ accountId: newsletter.accountId, ...reference, country: readCountry(request.headers) });
	// maiteam (P8d): a signup the old server took after its dump, clicked during the cutover hold: the catch-up confirms it.
	if (!contact && (await recordPendingAction("confirm", reference))) return answerPage({ ok: true });
	if (contact?.status !== "active") return answerPage({ error: "invalid" }, 400);
	// maiteam (P6): the click starts the contact's welcome sequences, which replace the welcome email, not the automations
	// confirming starts. On every click, so one that failed halfway is picked up by the next.
	const { inSequence } = await activateAwaitingEnrollments({ accountId: newsletter.accountId, contact });

	if (confirmed && isSendingEnabled()) {
		// Skipped while the newsletter confirms signups: the confirmation was their one email. Confirming proves they asked,
		// so it goes while the newsletter waits for its review, unless it was rejected (lib/signup-holds.js).
		after(() =>
			(inSequence
				? enterSequenceSubscriber({ newsletter, contact })
				: queueSignupEmail({ newsletter, contact, kind: "welcome", isVerified: true })
			).catch((error) => console.error(`[confirm] Welcome email for ${contact._id} failed:`, error.message))
		);
	}
	return answerPage({ ok: true });
}
