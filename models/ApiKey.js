import mongoose from "mongoose";
import { accountScoped } from "../lib/account-scope.js";

export const API_KEY_LEVELS = ["full", "signups", "read", "tagging"];

const apiKeySchema = new mongoose.Schema(
	{
		name: { type: String, required: true, trim: true },
		prefix: { type: String, required: true },
		// The key itself is the lookup: unique across accounts, and it decides the account.
		hash: { type: String, required: true, unique: true },
		// full: every customer action. signups: only adding contacts, for keys in website code. read: only the
		// read-only actions that stay inside MailCheap, for dashboards and reports. tagging: only tag_known_contact, for an
		// app telling mailcheap what a known contact did there (lib/actions/define-action.js canKeyUse). Keys made before
		// levels existed have none and count as signups (lib/api-key-tokens.js getKeyLevel).
		level: { type: String, enum: API_KEY_LEVELS },
		// A team member's key (models/TeamMember.js), in the owner's account: it works on their newsletter, with their role
		// there, while the user who created it is still on its team (lib/team-access.js).
		memberId: { type: mongoose.Schema.Types.ObjectId },
		userId: { type: mongoose.Schema.Types.ObjectId },
		lastUsedAt: { type: Date },
		revokedAt: { type: Date },
	},
	{ timestamps: true }
);

apiKeySchema.plugin(accountScoped);
apiKeySchema.index({ accountId: 1, createdAt: -1 });

export default mongoose.models.ApiKey || mongoose.model("ApiKey", apiKeySchema);
