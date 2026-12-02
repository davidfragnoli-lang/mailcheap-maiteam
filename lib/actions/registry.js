import "server-only";
import { apiKeyActions } from "@/lib/actions/api-keys";
import { authorActions } from "@/lib/actions/authors";
import { automationActions } from "@/lib/actions/automations";
import { billingActions } from "@/lib/actions/billing";
import { campaignActions } from "@/lib/actions/campaigns";
import { connectedAppActions } from "@/lib/actions/connected-apps";
import { contactActions } from "@/lib/actions/contacts";
import { domainActions } from "@/lib/actions/domains";
import { reportActions } from "@/lib/maiteam/report-actions";
import { sequenceActions } from "@/lib/maiteam/sequence-actions";
import { tagActions } from "@/lib/maiteam/tag-contact-action";
import { newsletterActions } from "@/lib/actions/newsletters";
import { notificationActions } from "@/lib/actions/notifications";
import { overviewActions } from "@/lib/actions/overview";
import { segmentActions } from "@/lib/actions/segments";
import { teamActions } from "@/lib/actions/team";
import { uploadActions } from "@/lib/actions/uploads";
import { lookActions } from "@/lib/maiteam/look-actions";
import { sendCapActions } from "@/lib/maiteam/send-cap-actions";

// Every customer action, in the order the docs list them. Admin and sign-in aren't customer actions.
export const ACTIONS = [
	...overviewActions,
	...newsletterActions,
	...teamActions,
	...notificationActions,
	// maiteam (PATCHES.md P3c): the email look.
	...lookActions,
	...sendCapActions,
	...campaignActions,
	...authorActions,
	...automationActions,
	...contactActions,
	// maiteam (PATCHES.md P20): tag a known contact, for a tagging only key.
	...tagActions,
	...segmentActions,
	// maiteam (PATCHES.md P6): welcome sequences.
	...sequenceActions,
	// maiteam (PATCHES.md P19): read-only reports, for a read only key.
	...reportActions,
	...domainActions,
	...uploadActions,
	...apiKeyActions,
	...connectedAppActions,
	...billingActions,
];

const BY_NAME = new Map(ACTIONS.map((action) => [action.name, action]));
if (BY_NAME.size !== ACTIONS.length) throw new Error("Two actions share a name");

export function getAction(name) {
	return BY_NAME.get(name) ?? null;
}

export const ACTION_GROUPS = [...new Set(ACTIONS.map(({ group }) => group))];
