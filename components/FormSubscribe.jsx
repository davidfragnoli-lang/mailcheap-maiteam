"use client";

import { useActionState, useEffect, useRef } from "react";
import { Check, Loader2, MailOpen } from "lucide-react";
import { subscribe } from "@/app/archive/actions";
import FieldsSignupProtection from "@/components/maiteam/FieldsSignupProtection";
import { Button } from "@/components/ui/button";
import { useSignupProtection } from "@/lib/maiteam/use-signup-protection";
import { joinSentences } from "@/lib/reader-texts";
import { storeValue, subscribedKey } from "@/lib/storage";
import { cn } from "@/lib/utils";
import { SIGNUP_EVENT } from "@/lib/website-analytics";

// newsletter: from toSubscribePitch (lib/archive-data.js), with its texts.
export default function FormSubscribe({ newsletter, className }) {
	const { slug, texts, hasPendingHint } = newsletter;
	const [state, action, isPending] = useActionState(subscribe, null);
	// maiteam (P5): Turnstile, the fill stamp and typo suggestions.
	const formRef = useRef(null);
	const protection = useSignupProtection(state, formRef);

	useEffect(() => {
		if (!state?.ok) return;
		if (!state.pending) storeValue(subscribedKey(slug), 1);
		window.dispatchEvent(new Event(SIGNUP_EVENT));
	}, [state, slug]);

	if (state?.pending) {
		return (
			<CardConfirmEmail email={state.email} inbox={state.inbox} texts={texts} hasHint={hasPendingHint} className={className} />
		);
	}

	if (state?.ok) {
		return (
			<p
				role="status"
				className={cn("flex min-h-12 items-center justify-center gap-2 font-medium text-balance animate-enter", className)}
			>
				<span className="grid size-6 shrink-0 place-items-center rounded-full bg-emerald-500/15 text-emerald-600 dark:text-emerald-400">
					<Check className="size-3.5 animate-icon-in" />
				</span>
				{joinSentences(texts.subscribed, texts.subscribedText)}
			</p>
		);
	}

	return (
		<form ref={formRef} action={action} className={cn("w-full", className)}>
			<input type="hidden" name="newsletter" value={slug} />
			<div aria-hidden="true" className="absolute -left-[10000px] size-px overflow-hidden">
				<input type="text" name="website" tabIndex={-1} autoComplete="off" />
			</div>
			<div className="flex items-center gap-1.5 rounded-xl bg-background p-1.5 shadow-border transition-shadow duration-150 focus-within:shadow-border-hover focus-within:ring-3 focus-within:ring-ring/25">
				<input
					type="email"
					name="email"
					required
					autoComplete="email"
					placeholder="you@example.com"
					aria-label="Email"
					value={protection.email}
					onChange={protection.onEmailChange}
					className="h-9 min-w-0 flex-1 bg-transparent px-2.5 text-base outline-none placeholder:text-muted-foreground"
				/>
				<Button type="submit" disabled={isPending} className="h-9 min-w-24 rounded-md px-4">
					{isPending ? <Loader2 className="animate-spin" /> : texts.subscribe}
				</Button>
			</div>
			<FieldsSignupProtection state={state} protection={protection} />
			{state?.error && !state.suggestion && (
				<p role="alert" className="mt-2 text-sm text-destructive">
					{state.error}
				</p>
			)}
		</form>
	);
}

// Until they click the link, they get nothing: say so plainly and put their inbox one tap away. Amber over the page's
// own color, so it reads on every newsletter theme.
function CardConfirmEmail({ email, inbox, texts, hasHint, className }) {
	return (
		<div
			role="status"
			className={cn(
				"w-full rounded-2xl bg-[color-mix(in_oklab,var(--color-amber-500)_12%,var(--background))] p-5 text-left ring-1 ring-amber-500/30 animate-enter",
				className
			)}
		>
			<div className="flex items-start gap-3.5">
				<span className="relative grid size-10 shrink-0 place-items-center rounded-full bg-amber-500 text-white">
					<MailOpen className="size-5 animate-icon-in" aria-hidden="true" />
					<span className="absolute -top-0.5 -right-0.5 size-3 animate-pulse rounded-full bg-red-500 ring-2 ring-[color-mix(in_oklab,var(--color-amber-500)_12%,var(--background))]" />
				</span>
				<div className="min-w-0">
					<p className="font-semibold text-foreground">{texts.pending}</p>
					<p className="text-sm font-medium break-words text-foreground">{email}</p>
					<p className="mt-1 text-sm leading-relaxed text-pretty text-foreground/75">{texts.pendingText}</p>
				</div>
			</div>
			{inbox && (
				<Button asChild size="lg" className="mt-4 w-full">
					<a href={inbox.url} target="_blank" rel="noopener noreferrer">
						Open {inbox.name}
					</a>
				</Button>
			)}
			{hasHint && <p className="mt-3 text-xs text-foreground/60">Not in your inbox? Check Promotions or Spam.</p>}
		</div>
	);
}
