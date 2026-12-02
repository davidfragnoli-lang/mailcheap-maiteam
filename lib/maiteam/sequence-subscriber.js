import "server-only";
import { enterNewSubscriber } from "@/lib/automations";

// maiteam (PATCHES.md P6): a sequence replaces the newsletter's saved welcome email, and nothing else. Upstream starts a
// new subscriber's joined automations, and those of the tags they joined with, in the same call that queues their welcome
// email (lib/signup-holds.js, queueSignupEmail with kind "welcome"). Where a sequence skips that call (add_contact, the
// confirmation click), this starts the automations alone, at the same moment: an active signup, or the click that
// confirms a pending one. An automation takes a contact once (AutomationRun's unique { automationId, contactId }), so a
// repeat enters nobody twice. The IDs of the automations they entered.
export function enterSequenceSubscriber({ newsletter, contact }) {
	return enterNewSubscriber({ newsletter, contact }).catch((error) => {
		console.error(`[automations] ${contact._id} couldn't enter the newsletter's automations:`, error.message);
		return [];
	});
}
