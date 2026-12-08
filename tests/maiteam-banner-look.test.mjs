import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { activate, as, callApi, catchRedirect, form, signIn, startTestApp } from "./helpers/app.mjs";
import { contrastProblems, readBanner, resolveTheme } from "../lib/maiteam/email-look.js";
import { readLookInput } from "../lib/maiteam/look-actions.js";
import { renderEmail } from "../lib/render-email.js";

// maiteam (PATCHES.md P21): the banner layout. A card that opens with one picture (the same fixed file for every
// reader), the subject as a centred headline, the one button as a pill, an <img data-bleed> of the content shown edge
// to edge after it, and the footer centred on the page under the card. The fortuna lists use it for the r4 look
// (QI-29002); every other layout renders as before.
const BANNER = { src: "https://fortuna.maiteam.ch/mail/fortuna-mail-banner-1200x300.v1.jpg", alt: "fortuna", hold: "#2d2a31" };
const SHOT = "https://fortuna.maiteam.ch/mail/fortuna-mail-product-welcome-en-1200x800.v1.jpg";
const LOOK = {
	preset: "maiteam",
	product: "fortuna",
	layout: "banner",
	wordmark: "",
	titleFromSubject: true,
	light: { page: "#f2f1ec", card: "#ffffff", text: "#1a1a18", accent: "#6e5c96", muted: "#6b6a64" },
	dark: { enabled: true, page: "#141412", card: "#1e1e1c", text: "#f2f1ec", accent: "#ae9cd2", muted: "#a3a29b" },
	banner: BANNER,
};
const MARKDOWN = [
	"Hi,",
	"Someone asked to join the list with this address.",
	'<a href="{{confirm_url}}" data-button>Confirm my email</a>',
	`<img data-bleed data-hold="#1b1b1b" src="${SHOT}" width="600" height="400" alt="fortuna with an example household &amp; a phone.">`,
	"If you didn't ask for this, do nothing.",
	"David",
].join("\n\n");

function render(markdown, look, subject = "Confirm your email for fortuna") {
	return renderEmail({ markdown, subject, previewText: "One click.", newsletter: { name: "fortuna", language: "en", theme: { look } }, unsubscribeUrl: "https://example.com/u" });
}

describe("banner look: what is stored", () => {
	test("the API stores a banner look with its picture, cleaned", () => {
		const stored = readLookInput({ ...LOOK, banner: { src: ` ${BANNER.src} `, alt: " fortuna ", hold: "#2D2A31" } });
		assert.equal(stored.layout, "banner");
		assert.deepEqual(stored.banner, BANNER);
		assert.equal(stored.product, "fortuna");
	});

	test("the banner layout refuses a picture readers could not all share or that would not show", () => {
		for (const banner of [
			undefined,
			null,
			{ ...BANNER, src: "http://fortuna.maiteam.ch/mail/b.jpg" },
			{ ...BANNER, src: `${BANNER.src}?u=123` },
			{ ...BANNER, src: `${BANNER.src}#x` },
			{ ...BANNER, src: "https://fortuna.maiteam.ch/mail/b.svg" },
			{ ...BANNER, src: 'https://fortuna.maiteam.ch/mail/b".jpg' },
			{ ...BANNER, src: `https://fortuna.maiteam.ch/${"a".repeat(500)}.jpg` },
			{ ...BANNER, alt: "" },
			{ ...BANNER, alt: "a".repeat(121) },
			{ ...BANNER, hold: "red" },
			{ src: BANNER.src, alt: BANNER.alt },
		]) {
			assert.throws(() => readLookInput({ ...LOOK, banner }), /banner layout needs a picture/, JSON.stringify(banner));
		}
	});

	test("another layout stores no banner, so switching back takes the picture away", () => {
		for (const layout of ["plain", "card"]) {
			const stored = readLookInput({ ...LOOK, layout });
			assert.equal(stored.layout, layout);
			assert.equal("banner" in stored, false, layout);
		}
	});

	test("a stored banner look whose picture went bad reads as a card, never as a broken picture", () => {
		assert.equal(resolveTheme({ ...LOOK, banner: { ...BANNER, src: "javascript:alert(1)" } }).layout, "card");
		assert.equal(resolveTheme({ ...LOOK, banner: undefined }).layout, "card");
		assert.deepEqual(resolveTheme(LOOK).banner, BANNER);
		assert.equal(readBanner({ ...BANNER, alt: "a\u0007b" }), null);
	});

	test("the r4 colours pass the contrast check, card and page both", () => {
		assert.deepEqual(contrastProblems(LOOK), []);
	});
});

describe("banner look: the email", () => {
	// A wordmark left in the look is not printed: the banner carries the name.
	const { html, text } = render(MARKDOWN, readLookInput({ ...LOOK, wordmark: "fortuna by maiteam" }));

	test("the banner opens the card: width, height, alt and its hold colour, top corners rounded", () => {
		const card = html.indexOf('class="card"');
		const first = html.slice(card).match(/<img\b[^>]*>/)[0];
		assert.ok(first.includes(`src="${BANNER.src}"`));
		assert.match(first, / width="600" height="150" alt="fortuna"/);
		assert.match(first, /background:#2d2a31;/);
		assert.match(html.slice(card, html.indexOf(first)), /bgcolor="#2d2a31" style="background:#2d2a31;border-radius:16px 16px 0 0;/);
		assert.ok(!html.includes('class="wordmark"') && !html.includes("fortuna by maiteam"), "the banner carries the name; no text wordmark");
	});

	test("the subject is the centred headline", () => {
		assert.match(html, /<h1 class="title" style="[^"]*font-size:30px;line-height:36px;font-weight:700;[^"]*text-align:center;">Confirm your email for fortuna<\/h1>/);
	});

	test("the one button is a centred malva pill in a cell that carries its colour, dark too", () => {
		assert.match(
			html,
			/<table role="presentation" cellpadding="0" cellspacing="0" border="0" align="center" style="margin:0 auto;"><tr><td class="button-cell" bgcolor="#6e5c96" style="background:#6e5c96;border-radius:26px;"><a class="button" style="display:inline-block;padding:16px 36px;border-radius:26px;background:#6e5c96;color:#ffffff;[^"]*font-weight:700;line-height:20px;[^"]*" href="\{\{confirm_url\}\}">Confirm my email<\/a><\/td><\/tr><\/table>/
		);
		assert.ok(html.includes(".body td.button-cell { background: #ae9cd2 !important; }"));
		assert.ok(html.includes(".body a.button { background: #ae9cd2 !important; color: #141412 !important; }"));
	});

	// P23 (QI-29028 QA, 8 Dec 2026): Outlook.com's dark theme drew the label #141412 on its own darker malva (2.5:1) and
	// the button's row black.
	test("in Outlook.com's dark mode the button keeps Outlook's fill and its white label, on the card", () => {
		const outlook = html.slice(html.indexOf("[data-ogsc]"), html.indexOf("</style>"));
		assert.ok(outlook.includes("[data-ogsc] .body a.button { color: #ffffff !important; }"), "the light label, over the link colour");
		assert.ok(!/\[data-ogsb\][^{]*(a\.button|button-cell)/.test(outlook), "no fill Outlook's inline one would beat");
		assert.ok(!/\[data-ogsb\] body\b/.test(outlook), "Outlook reads `body` as `div`");
		assert.ok(outlook.includes("[data-ogsb] .page { background: #141412 !important; }"));
	});

	test("the content's picture is its own edge-to-edge row after the button, with what follows under it", () => {
		const button = html.indexOf("Confirm my email</a>");
		const shot = html.indexOf(`src="${SHOT}"`);
		const after = html.indexOf("If you didn&#39;t ask for this");
		assert.ok(button > 0 && button < shot && shot < after, "button, picture, then the rest");
		const row = html.slice(html.lastIndexOf("<tr>", shot), html.indexOf("</tr>", shot) + 5);
		assert.match(row, /^<tr><td bgcolor="#1b1b1b" style="background:#1b1b1b;font-size:0;line-height:0;"><img src="[^"]+" width="600" alt="fortuna with an example household &amp; a phone\." style="display:block;width:100%;max-width:600px;height:auto;border:0;background:#1b1b1b;/);
		assert.ok(!html.includes("data-bleed"), "the marker does not reach the reader");
		assert.equal(html.match(/<img\b/g).length, 2);
	});

	test("P22: pictures off, the content picture shrinks to its alt line (no height attribute), the banner keeps its band", () => {
		const shot = html.slice(html.lastIndexOf("<img", html.indexOf(`src="${SHOT}"`)), html.indexOf(">", html.indexOf(`src="${SHOT}"`)) + 1);
		assert.ok(!/\sheight="/.test(shot), "a height attribute makes Gmail keep a 600 x 400 empty block when pictures are off");
		assert.match(shot, / width="600" /);
		assert.match(shot, /height:auto;/);
		assert.match(shot, /color:#ffffff;font:14px\/1\.4 [^;"]+;text-align:center;"/);
		assert.match(html, /<img src="https:\/\/fortuna\.maiteam\.ch\/mail\/fortuna-mail-banner-1200x300\.v1\.jpg" width="600" height="150" alt="fortuna"/);
		const { html: tall } = render(MARKDOWN.replace('height="400"', 'height="900"'), readLookInput(LOOK));
		assert.equal(tall, html, "the height the content writes is not used");
	});

	test("the footer sits centred on the page under the card", () => {
		const cardEnd = html.lastIndexOf("</table></td></tr>");
		const footer = html.indexOf('class="footer"');
		assert.ok(footer > cardEnd);
		assert.match(html, /<td class="footer" align="center" style="padding:28px 24px 0;[^"]*font-size:12px;line-height:20px;color:#6b6a64;text-align:center;">/);
	});

	test("the text part is the same as under the plain look: no picture, same words", () => {
		const plain = render(MARKDOWN, readLookInput({ ...LOOK, layout: "plain", wordmark: "fortuna by maiteam" })).text;
		assert.equal(text, plain);
		assert.ok(!text.includes("fortuna-mail-"));
	});

	test("a mail without a content picture is one body under the headline", () => {
		const { html: only } = render("Hi,\n\nThanks.\n\n<a href=\"https://fortuna.maiteam.ch\" data-button>Open fortuna</a>\n\nDavid", readLookInput(LOOK));
		assert.equal(only.match(/<img\b/g).length, 1, "the banner only");
		assert.equal(only.match(/class="body inset"/g).length, 1);
		assert.ok(only.includes("Open fortuna</a></td></tr></table></div>"));
	});

	test("the html stays far under Gmail's 102 KB clip", () => {
		assert.ok(Buffer.byteLength(html) < 20_000, String(Buffer.byteLength(html)));
	});
});

describe("other layouts", () => {
	test("a card or plain look keeps its own button and shows a data-bleed picture in the column", () => {
		for (const layout of ["plain", "card"]) {
			const { html } = render(MARKDOWN, readLookInput({ ...LOOK, layout }));
			assert.match(html, /<a class="button" style="display:inline-block;padding:12px 20px;border-radius:10px;/, layout);
			assert.ok(!html.includes("button-cell"), layout);
			assert.ok(html.includes(`src="${SHOT}"`), layout);
			assert.ok(!html.includes(BANNER.src), layout);
		}
	});
});

describe("banner look over the API", () => {
	let app;
	before(async () => {
		app = await startTestApp();
	});
	after(() => app?.stop());

	test("PATCH /newsletters/{id}/email-look stores the banner and answers it; a card look takes it away", async () => {
		const actions = await import("../app/(app)/newsletters/actions.js");
		const apiKeys = await import("../app/(app)/api-keys/actions.js");
		const Newsletter = (await import("../models/Newsletter.js")).default;
		const user = await signIn("banner-look@example.com");
		await activate(user);
		const url = await as(user, () => catchRedirect(actions.saveNewsletter(null, form({ name: "fortuna", slug: "banner-fortuna", fromName: "David", postalAddress: "1 Main St" }))));
		const id = url.split("/").at(-1);
		const key = (await as(user, () => apiKeys.createApiKey(null, form({ name: "Loader", level: "full" })))).key;
		const stored = async () => (await Newsletter.findById(id).setOptions({ crossAccount: true }).lean()).theme.look;

		const set = await callApi("PATCH", `/api/v1/newsletters/${id}/email-look`, { key, body: { look: LOOK } });
		assert.equal(set.status, 200);
		assert.deepEqual(set.body.look.banner, BANNER);
		assert.equal(set.body.look.layout, "banner");
		assert.deepEqual((await stored()).banner, BANNER);
		assert.equal((await stored()).layout, "banner");

		const refused = await callApi("PATCH", `/api/v1/newsletters/${id}/email-look`, { key, body: { look: { ...LOOK, banner: { ...BANNER, src: `${BANNER.src}?id=1` } } } });
		assert.equal(refused.status, 400);
		assert.deepEqual((await stored()).banner, BANNER, "nothing changes on a refusal");

		const back = await callApi("PATCH", `/api/v1/newsletters/${id}/email-look`, { key, body: { look: { ...LOOK, layout: "plain", wordmark: "fortuna by maiteam" } } });
		assert.equal(back.status, 200);
		assert.equal((await stored()).layout, "plain");
		assert.equal((await stored()).banner, undefined);
	});
});
