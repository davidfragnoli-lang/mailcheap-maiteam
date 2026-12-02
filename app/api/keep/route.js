import { keepContact } from "@/lib/contacts";
import { connectDb } from "@/lib/db";
import { verifyKeepToken } from "@/lib/last-chance";
import { recordPendingAction } from "@/lib/maiteam/cutover";
import { answerPage, describeOrigin, isFromPage, readLinkToken } from "@/lib/link-pages";
import { findNewsletterAnywhere } from "@/lib/public-newsletters";
import { getClientIp, isRateLimited } from "@/lib/rate-limit";

// People click from home and office networks; a shared one still fits several readers.
const PER_IP = { name: "keep-ip", limit: 20, window: "10 m" };

// The last chance's page script (components/FormKeep.jsx) posts its link's token here (lib/link-pages.js).
export async function POST(request) {
	if (!isFromPage(request.headers)) {
		console.warn(`[keep] Refused a keep that didn't come from its page: ${describeOrigin(request.headers)}`);
		return answerPage({ error: "refused" }, 403);
	}
	if (await isRateLimited({ ...PER_IP, key: getClientIp(request.headers) })) return answerPage({ error: "busy" }, 429);
	const reference = verifyKeepToken(await readLinkToken(request));
	if (!reference) return answerPage({ error: "invalid" }, 400);

	await connectDb();
	const newsletter = await findNewsletterAnywhere({ _id: reference.newsletterId });
	const contact = newsletter && (await keepContact({ accountId: newsletter.accountId, ...reference }));
	if (contact) return answerPage({ ok: true });
	// maiteam (P8d): during the cutover hold, a contact the catch-up hasn't brought yet.
	return (await recordPendingAction("keep", reference)) ? answerPage({ ok: true }) : answerPage({ error: "invalid" }, 400);
}
