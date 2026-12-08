// maiteam (PATCHES.md P3c): the themed email wrapper of the old fork's lib/render-email.js (7bdd14c), ported as it
// was, so an accepted look renders the same bytes: a page and optional card, the wordmark with its full stop and one
// rule, every colour and email-safe font inline for clients that drop <style>, a <a data-button> filled with the look's
// button colour, and a prefers-color-scheme block (with Outlook.com's data-ogs* hooks) for dark mode. lib/render-email.js
// calls it only for a non-default look on a markdown or rich issue; everything else is upstream's own path.
import { EMAIL_BOX_TAG, inlineCalloutStyles } from "../callouts.js";
import { cleanRichHtml } from "../clean-html.js";
import { getEmailLanguage, getEmailStrings, getReason } from "./email-language.js";
import { BANNER_SIZE, CODE_FONT_STACK, FONT_STACKS, HEX_COLOR_PATTERN, isDefaultTheme, resolveTheme } from "./email-look.js";

// Email-safe tags the body can carry colours on; the <style> block repeats them for clients that keep it.
const BODY_LINK_PATTERN = /<a\s(?![^>]*\bstyle=)/gi;
// The one call to action: a link marked <a data-button href="...">. It is filled with the look's button
// colour, which is kept apart from the link colour. A marked link that brings its own style keeps it.
const BODY_BUTTON_PATTERN = /<a\s((?![^>]*\bstyle=)[^>]*?)\s*\bdata-button(?:="[^"]*")?([^>]*)>/gi;
const BODY_HEADING_PATTERN = /<(h[1-3])(?![^>]*\bstyle=)/gi;
// Outlook's Word engine does not pass a font down from the table to the text inside it, so every text block
// names its own. Links and other inline tags take their block's font, so a link inside a headline keeps the
// headline's.
const BODY_TEXT_TAGS = ["p", "li", "blockquote", "td", "th", "pre"];
const CODE_TAGS = ["code", "pre"];
const STYLE_ATTRIBUTE_PATTERN = /\sstyle="([^"]*)"/i;
// Where the editor puts a picture in the column (upstream's data-align). Center, the default, is the old fork's margin.
const IMAGE_MARGINS = { left: "24px auto 24px 0", center: "24px auto", right: "24px 0 24px auto" };

// maiteam (PATCHES.md P21): a picture the banner layout shows edge to edge in the card, as its own row. It is marked
// <img data-bleed …> in the content; the layout splits the body there. Other layouts show it as any other picture.
const BLEED_ATTRIBUTE_PATTERN = /\sdata-bleed(?:="[^"]*")?(?=[\s>/])/i;
const BLEED_IMAGE_PATTERN = /(?:<p[^>]*>\s*)?(<img\b[^>]*\sdata-bleed(?:="[^"]*")?[^>]*>)(?:\s*<\/p>)?/i;
// A paragraph that holds only the call to action: the banner layout centres it as a pill.
const BUTTON_PARAGRAPH_PATTERN = /<p\b[^>]*>\s*(<a class="button"[^>]*>[\s\S]*?<\/a>)\s*<\/p>/gi;
// The banner layout's measures, from the design's mail shell (maiteam-tracker-design 3b081a0, mail-look/qi29002-r4).
const BANNER_LAYOUT = { pad: 48, radius: 16, buttonRadius: 26 };

// An author's picture, as lib/render-email.js takes it.
const AUTHOR_IMAGE_PATTERN = /^https:\/\/[^\s"'<>]+$/;

// The same as lib/render-email.js's: kept here so the two modules don't import each other.
function escapeHtml(value) {
	return String(value ?? "")
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&#39;");
}

// The look a document renders with, or null for upstream's own email: no look, or the default one. The dashboard's
// dark preview renders the look's dark colours as the light ones.
export function getEmailLook(stored, previewScheme = "light") {
	if (!stored) return null;
	const resolved = resolveTheme(stored);
	if (isDefaultTheme(resolved)) return null;
	if (previewScheme === "dark" && resolved.dark.enabled) {
		return { ...resolved, light: { ...resolved.dark }, dark: { ...resolved.dark, enabled: false } };
	}
	return resolved;
}

// The old fork's default look filled a marked button with its ink, labelled white, and was otherwise upstream's plain
// email. A stored default look keeps that; an email without any look is left exactly as upstream renders it.
const DEFAULT_BUTTON = { button: "#18181b", buttonText: "#ffffff" };

export function withDefaultLookButtons(bodyHtml, stored) {
	return stored ? inlineButtons(bodyHtml, DEFAULT_BUTTON) : bodyHtml;
}

// Editor content with its layout inline, as the old fork wrote it: images centered with an 8px radius (left or right
// when upstream's editor aligned them), and no margin on the paragraph inside each list item.
export function lookRichBody(html) {
	return inlineCalloutStyles(cleanRichHtml(html))
		.replaceAll("<li><p>", '<li><p style="margin:0;">')
		.replace(/<img\b([^>]*)>/gi, (tag, attributes) => {
			if (BLEED_ATTRIBUTE_PATTERN.test(attributes)) return tag;
			const align = attributes.match(/\sdata-align="(left|right)"/)?.[1];
			const margin = IMAGE_MARGINS[align] ?? IMAGE_MARGINS.center;
			const kept = attributes.replace(/\sdata-align="[^"]*"/, "");
			return `<img style="display:block;max-width:100%;height:auto;margin:${margin};border-radius:8px;"${kept}>`;
		});
}

function footerHtml({ newsletter, unsubscribeUrl, theme, isConfirmation = false }) {
	const address = newsletter?.postalAddress
		? `<br>${escapeHtml(newsletter.postalAddress)}`
		: "";
	const color = theme.footerTone === "quiet" ? theme.light.muted : theme.light.text;
	const strings = getEmailStrings(newsletter);
	// P21: under a banner card the footer is centred on the page, without a rule.
	if (theme.layout === "banner") {
		return `<tr><td class="footer" align="center" style="padding:28px 24px 0;font-family:${FONT_STACKS[theme.bodyFont]};font-size:12px;line-height:20px;color:${color};text-align:center;">
${getReason(strings, { isConfirmation })(escapeHtml(newsletter?.name || strings.fallbackName))}<br>
<a href="${unsubscribeUrl}" style="color:${color};text-decoration:underline;">${strings.unsubscribe}</a>${address}
</td></tr>`;
	}
	return `<tr><td class="footer" style="padding:32px 0 0;font-family:${FONT_STACKS[theme.bodyFont]};font-size:12px;line-height:1.6;color:${color};border-top:1px solid ${theme.light.line};">
${getReason(strings, { isConfirmation })(escapeHtml(newsletter?.name || strings.fallbackName))}<br>
<a href="${unsubscribeUrl}" style="color:${color};text-decoration:underline;">${strings.unsubscribe}</a>${address}
</td></tr>`;
}

function preheaderHtml(previewText) {
	if (!previewText) return "";
	// Padding characters stop clients from pulling body text into the inbox preview.
	return `<div style="display:none;max-height:0;overflow:hidden;opacity:0;" data-preheader>${escapeHtml(previewText)}${"&#847;&zwnj;&nbsp;".repeat(40)}</div>`;
}

function readOnlineLink(webUrl, color, newsletter) {
	return `<a class="readonline" href="${escapeHtml(webUrl)}" style="color:${color};text-decoration:none;">${getEmailStrings(newsletter).readOnline}</a>`;
}

function buttonStyle({ button, buttonText }, font, pill = false) {
	if (pill) {
		return `display:inline-block;padding:16px 36px;border-radius:${BANNER_LAYOUT.buttonRadius}px;background:${button};color:${buttonText};${font ? `font-family:${font};` : ""}font-size:16px;font-weight:700;line-height:20px;text-decoration:none;`;
	}
	return `display:inline-block;padding:12px 20px;border-radius:10px;background:${button};color:${buttonText};${font ? `font-family:${font};` : ""}font-size:16px;font-weight:600;line-height:1.25;text-decoration:none;`;
}

// The built-in confirmation and last-chance buttons, and copy written for upstream's renderer (lib/render-email.js
// BUTTON_STYLE_PATTERN), are ink buttons. A maiteam look repaints them as its one button, so product mail keeps its
// product's colour; the old fork's other looks never did, so they leave them as they are.
const UPSTREAM_BUTTON_PATTERN = /(<a\s[^>]*style="display:inline-block;)background:#18181b;color:#ffffff;([^"]*?)border-radius:\d+px;/gi;

function repaintUpstreamButtons(bodyHtml, colors, pill = false) {
	return bodyHtml.replace(UPSTREAM_BUTTON_PATTERN, (_, start, middle) => {
		// The class lets the dark-mode block repaint it too.
		const tagged = /\sclass=/.test(start) ? start : start.replace(/^<a\s/, '<a class="button" ');
		if (pill) return `${tagged}background:${colors.button};color:${colors.buttonText};${middle.replace(/padding:[^;]*;/i, "padding:16px 36px;").replace(/font-weight:[^;]*;/i, "font-weight:700;")}border-radius:${BANNER_LAYOUT.buttonRadius}px;`;
		return `${tagged}background:${colors.button};color:${colors.buttonText};${middle}border-radius:10px;`;
	});
}

function inlineButtons(bodyHtml, colors, font, pill = false) {
	return bodyHtml.replace(BODY_BUTTON_PATTERN, (_, before, after) => {
		const attributes = `${before}${after}`.trim();
		return `<a class="button" style="${buttonStyle(colors, font, pill)}"${attributes ? ` ${attributes}` : ""}>`;
	});
}

// Heading type: the page's grotesk is set tight and medium, a serif stays regular.
function headingStyle(theme, colors) {
	const font = FONT_STACKS[theme.headingFont];
	const spacing = theme.headingFont === "grotesk" ? "letter-spacing:-0.02em;font-weight:500;" : "font-weight:600;";
	return `font-family:${font};${spacing}color:${colors.heading};`;
}

// Names `font` on every opening tag of `tags`, inside the style attribute it already has or in a new one.
// A tag that already names a font keeps it.
function inlineFont(html, tags, font) {
	const pattern = new RegExp(`<(${tags.join("|")})\\b([^>]*)>`, "gi");
	return html.replace(pattern, (tag, name, attributes) => {
		const style = STYLE_ATTRIBUTE_PATTERN.exec(attributes);
		if (!style) return `<${name} style="font-family:${font};"${attributes}>`;
		if (/font-family\s*:/i.test(style[1])) return tag;
		const existing = style[1].trim();
		const joined = existing && !existing.endsWith(";") ? `${existing};` : existing;
		return `<${name}${attributes.replace(style[0], ` style="${joined}font-family:${font};"`)}>`;
	});
}

// Colours and fonts that have to survive a client dropping <style> ride on the tags themselves.
function inlineBodyStyles(bodyHtml, theme) {
	const { light } = theme;
	const pill = theme.layout === "banner";
	const repainted = theme.preset === "maiteam" ? repaintUpstreamButtons(bodyHtml, light, pill) : bodyHtml;
	const coloured = inlineButtons(repainted, light, FONT_STACKS[theme.bodyFont], pill)
		.replace(BODY_LINK_PATTERN, `<a style="color:${light.accent};" `)
		.replace(BODY_HEADING_PATTERN, (_, tag) => `<${tag} style="${headingStyle(theme, light)}line-height:1.25;margin:32px 0 12px;"`)
		.replaceAll(EMAIL_BOX_TAG, `<div class="box" style="margin:24px 0;padding:24px 24px 8px;border-radius:12px;background:${light.box};">`);
	// Code first, so a <pre> keeps the code face rather than the text one.
	return inlineFont(inlineFont(coloured, CODE_TAGS, CODE_FONT_STACK), BODY_TEXT_TAGS, FONT_STACKS[theme.bodyFont]);
}

// A dark block for the clients that read <style> and honour prefers-color-scheme (Apple Mail, iOS
// Gmail, Outlook for Mac); Outlook.com's own dark mode gets the same rules through its data-ogs* hooks.
// Button rules are added only when the email has a button, so an email without one renders as before.
function darkStyles(theme, hasButton) {
	const { light, dark } = theme;
	const footer = theme.footerTone === "quiet" ? dark.muted : dark.text;
	const banner = theme.layout === "banner";
	// P23 (QI-29028 QA, 8 Dec 2026): Outlook.com's dark mode writes its own darker shade of every inline background, inline
	// and !important, so no rule here can fill the banner's button: its label keeps the light one, readable on that fill.
	// Outlook also rewrites a `body` selector as `div`, which painted the button's row in the page colour. The other
	// layouts keep the old fork's bytes.
	const outlookLabel = banner ? light.buttonText : dark.buttonText;
	const outlookPage = banner ? "[data-ogsb] .page" : "[data-ogsb] body, [data-ogsb] .page";
	const rules = `
  body, .page, .page td.pad { background: ${dark.page} !important; }
  .card { background: ${dark.card} !important; }
  .col, .body, .body p, .body li, .body td, .wordmark, .title { color: ${dark.text} !important; }
  .body h1, .body h2, .body h3, .title { color: ${dark.heading} !important; }
  .body a, .body a span { color: ${dark.accent} !important; }${hasButton ? `
  .body a.button { background: ${dark.button} !important; color: ${dark.buttonText} !important; }` : ""}${hasButton && banner ? `
  .body td.button-cell { background: ${dark.button} !important; }` : ""}
  .footer, .footer a, .readonline { color: ${footer} !important; }
  .footer { border-top-color: ${dark.line} !important; }
  .body blockquote { border-left-color: ${dark.line} !important; color: ${dark.muted} !important; }
  .body hr { border-top-color: ${dark.line} !important; }
  .body code, .box { background: ${dark.box} !important; color: ${dark.text} !important; }`;
	return `@media (prefers-color-scheme: dark) {${rules}
}
[data-ogsc] .col, [data-ogsc] .body, [data-ogsc] .body p, [data-ogsc] .body li, [data-ogsc] .wordmark, [data-ogsc] .title { color: ${dark.text} !important; }
[data-ogsc] .body a { color: ${dark.accent} !important; }${hasButton ? `
[data-ogsc] .body a.button { color: ${outlookLabel} !important; }` : ""}
[data-ogsc] .footer, [data-ogsc] .footer a, [data-ogsc] .readonline { color: ${footer} !important; }
${outlookPage} { background: ${dark.page} !important; }
[data-ogsb] .card { background: ${dark.card} !important; }
[data-ogsb] .box { background: ${dark.box} !important; }${hasButton && !banner ? `
[data-ogsb] .body a.button { background: ${dark.button} !important; }` : ""}`;
}

function wordmarkHtml(theme) {
	if (!theme.wordmark) return "";
	const { light } = theme;
	const dot = theme.wordmarkDot ? `<span class="dot" style="color:${light.rule ?? light.accent};">.</span>` : "";
	const rule = light.rule
		? `<tr><td style="padding:0 0 24px;"><table role="presentation" cellpadding="0" cellspacing="0"><tr><td width="28" height="2" bgcolor="${light.rule}" style="width:28px;height:2px;font-size:0;line-height:0;background:${light.rule};">&nbsp;</td></tr></table></td></tr>
`
		: "";
	return `<tr><td class="wordmark" style="padding:0 0 ${light.rule ? "10" : "24"}px;${headingStyle(theme, light)}font-size:15px;line-height:1.2;">${escapeHtml(theme.wordmark)}${dot}</td></tr>
${rule}`;
}

// Upstream's byline (lib/render-email.js), in a look's muted colour: "By <name>", after their picture when they have one.
function bylineHtml(author, color, newsletter) {
	const image = AUTHOR_IMAGE_PATTERN.test(author.imageUrl ?? "")
		? `<img src="${escapeHtml(author.imageUrl)}" width="24" height="24" alt="" style="display:inline-block;width:24px;height:24px;border:0;border-radius:12px;object-fit:cover;vertical-align:middle;margin-right:8px;">`
		: "";
	return `${image}<span class="readonline" style="color:${color};vertical-align:middle;">${getEmailStrings(newsletter).by(escapeHtml(author.name))}</span>`;
}

function topRowHtml({ webUrl, author, light, bodyFont, newsletter }) {
	if (!author) {
		return webUrl
			? `<tr><td align="right" style="padding:0 0 24px;font-family:${bodyFont};font-size:12px;line-height:1;">${readOnlineLink(webUrl, light.muted, newsletter)}</td></tr>\n`
			: "";
	}
	const readOnline = webUrl
		? `<td align="right" valign="middle" style="font-size:12px;line-height:24px;white-space:nowrap;padding-left:16px;">${readOnlineLink(webUrl, light.muted, newsletter)}</td>`
		: "";
	return `<tr><td style="padding:0 0 24px;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="left" valign="middle" style="font-family:${bodyFont};font-size:14px;line-height:24px;">${bylineHtml(author, light.muted, newsletter)}</td>${readOnline}</tr></table></td></tr>\n`;
}

// P21: a picture as the banner layout shows it, edge to edge, its flat colour behind it while it loads or when pictures
// are off, and its alt text in white on that colour.
function bannerPicture({ src, alt, hold, width, height, radius, bodyFont }) {
	return `<img src="${escapeHtml(src)}" width="${width}" height="${height}" alt="${escapeHtml(alt)}" style="display:block;width:100%;max-width:${width}px;height:auto;border:0;border-radius:${radius};background:${hold};color:#ffffff;font:14px/1.4 ${bodyFont};">`;
}

// The content's edge-to-edge picture as a row of its own: the attributes it was written with, measures from the layout.
// P22 (QI-29028 QA, 5 Dec 2026): no height attribute. With width and height both written, Chrome (Gmail on the web)
// keeps a blocked picture at their proportions, so pictures off left a 600 x 400 empty block with one alt line on top.
// Width alone: a shown picture keeps its own proportions (height:auto), a blocked one shrinks to its alt text, centred
// in white on the hold colour. Apple Mail with remote content blocked already drew that line; it stays.
function bleedRow(tag, bodyFont) {
	const attribute = (name) => tag.match(new RegExp(`\\s${name}="([^"]*)"`, "i"))?.[1] ?? "";
	const width = BANNER_SIZE.width;
	const hold = HEX_COLOR_PATTERN.test(attribute("data-hold").toLowerCase()) ? attribute("data-hold").toLowerCase() : "#1b1b1b";
	// The attribute values come back as the content wrote them, already escaped.
	const src = attribute("src");
	const alt = attribute("alt");
	return `<tr><td bgcolor="${hold}" style="background:${hold};font-size:0;line-height:0;"><img src="${src}" width="${width}" alt="${alt}" style="display:block;width:100%;max-width:${width}px;height:auto;border:0;background:${hold};color:#ffffff;font:14px/1.4 ${bodyFont};text-align:center;"></td></tr>`;
}

// The call to action alone in its paragraph, centred as a pill in a cell that carries its colour (Outlook on Windows
// paints the cell when it squares the link).
function centreButtons(bodyHtml, colors) {
	return bodyHtml.replace(
		BUTTON_PARAGRAPH_PATTERN,
		(_, link) =>
			`<div style="padding:16px 0 8px;"><table role="presentation" cellpadding="0" cellspacing="0" border="0" align="center" style="margin:0 auto;"><tr><td class="button-cell" bgcolor="${colors.button}" style="background:${colors.button};border-radius:${BANNER_LAYOUT.buttonRadius}px;">${link}</td></tr></table></div>`
	);
}

// P21: the banner card (the design's mailLayout): the banner on top of a white card, the subject as a centred
// headline, the body, the content's edge-to-edge picture as a row of its own with what follows it under it, and the
// footer on the page under the card.
function bannerColumn({ body, subject, theme, bodyFont, readOnline }) {
	const { light, banner } = theme;
	const { pad, radius } = BANNER_LAYOUT;
	const styled = centreButtons(body, light);
	const bleed = styled.match(BLEED_IMAGE_PATTERN);
	const upper = bleed ? styled.slice(0, bleed.index) : styled;
	const lower = bleed ? styled.slice(bleed.index + bleed[0].length) : "";
	const hasText = (html) => html.replace(/<[^>]*>/g, "").trim().length > 0;
	const title = theme.titleFromSubject && subject
		? `<tr><td class="inset" align="center" style="padding:36px ${pad}px 4px;"><h1 class="title" style="margin:0;${headingStyle(theme, light)}font-size:30px;line-height:36px;font-weight:700;letter-spacing:-0.02em;text-align:center;">${escapeHtml(subject)}</h1></td></tr>\n`
		: "";
	const cell = (html, padding) => `<tr><td class="body inset" align="left" style="padding:${padding};font-family:${bodyFont};color:${light.text};font-size:16px;line-height:26px;word-break:break-word;">${html}</td></tr>\n`;
	const top = readOnline ? `<tr><td class="inset" style="padding:24px ${pad}px 0;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0">${readOnline}</table></td></tr>\n` : "";
	const firstTop = title ? 24 : 36;
	const rows = [
		`<tr><td bgcolor="${banner.hold}" style="background:${banner.hold};border-radius:${radius}px ${radius}px 0 0;font-size:0;line-height:0;">${bannerPicture({ ...banner, ...BANNER_SIZE, radius: `${radius}px ${radius}px 0 0`, bodyFont })}</td></tr>\n`,
		top,
		title,
		hasText(upper) || !bleed ? cell(upper, `${firstTop}px ${pad}px ${bleed ? 32 : 40}px`) : "",
		bleed ? `${bleedRow(bleed[1], bodyFont)}\n` : "",
		bleed && hasText(lower) ? cell(lower, `32px ${pad}px 40px`) : "",
	].join("");
	return `<tr><td class="card" bgcolor="${light.card}" style="background:${light.card};border-radius:${radius}px;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
${rows}</table></td></tr>`;
}

function wrapThemedBody({ bodyHtml, subject, previewText, footer, webUrl, author = null, theme, newsletter }) {
	const { light, dark } = theme;
	if (theme.layout === "banner" && theme.banner) return wrapBannerBody({ bodyHtml, subject, previewText, footer, webUrl, author, theme, newsletter });
	const bodyFont = FONT_STACKS[theme.bodyFont];
	const title = theme.titleFromSubject && subject
		? `<h1 class="title" style="margin:0 0 24px;${headingStyle(theme, light)}font-size:30px;line-height:1.15;">${escapeHtml(subject)}</h1>\n`
		: "";
	const body = `${title}${inlineBodyStyles(bodyHtml, theme)}`;
	const column =
		theme.layout === "card"
			? `<tr><td class="card" bgcolor="${light.card}" style="background:${light.card};border-radius:12px;padding:32px 36px 20px;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td class="body" style="font-family:${bodyFont};color:${light.text};">${body}</td></tr></table></td></tr>`
			: `<tr><td class="body" style="font-family:${bodyFont};color:${light.text};">${body}</td></tr>`;
	const readOnline = topRowHtml({ webUrl, author, light, bodyFont, newsletter });
	const schemes = dark.enabled ? "light dark" : "light";
	return `<!DOCTYPE html>
<html lang="${getEmailLanguage(newsletter)}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="${schemes}">
<meta name="supported-color-schemes" content="${schemes}">
<title>${escapeHtml(subject)}</title>
<style>
:root { color-scheme: ${schemes}; supported-color-schemes: ${schemes}; }
.body a { color: ${light.accent}; }
.body img { max-width: 100%; height: auto; border-radius: 8px; }
.body h1, .body h2, .body h3 { ${headingStyle(theme, light)} line-height: 1.25; margin: 32px 0 12px; }
.body p, .body ul, .body ol { margin: 0 0 16px; }
.body blockquote { margin: 0 0 16px; padding-left: 16px; border-left: 3px solid ${light.line}; color: ${light.muted}; }
.body code { font-family: ${CODE_FONT_STACK}; font-size: 14px; background: ${light.box}; padding: 2px 4px; border-radius: 4px; }
.body hr { border: 0; border-top: 1px solid ${light.line}; margin: 32px 0; }
@media (max-width: 480px) { .card { padding: 24px 20px 12px !important; } .pad { padding: 24px 16px !important; } }
${dark.enabled ? darkStyles(theme, body.includes('<a class="button"')) : ""}
</style>
</head>
<body class="page" bgcolor="${light.page}" style="margin:0;padding:0;background:${light.page};">
${preheaderHtml(previewText)}
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" class="page" bgcolor="${light.page}" style="background:${light.page};">
<tr><td align="center" class="pad" style="padding:32px 20px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" class="col" style="max-width:600px;font-family:${bodyFont};font-size:16px;line-height:1.65;color:${light.text};">
${wordmarkHtml(theme)}${readOnline}${column}
${footer}
</table>
</td></tr>
</table>
</body>
</html>`;
}

// P21: the whole banner email. The head and the dark block are the other layouts'; the page has more room under the card.
function wrapBannerBody({ bodyHtml, subject, previewText, footer, webUrl, author, theme, newsletter }) {
	const { light, dark } = theme;
	const bodyFont = FONT_STACKS[theme.bodyFont];
	const body = inlineBodyStyles(bodyHtml, theme);
	const readOnline = topRowHtml({ webUrl, author, light, bodyFont, newsletter }).replace(/padding:0 0 24px;/, "padding:0;");
	const column = bannerColumn({ body, subject, theme, bodyFont, readOnline });
	const schemes = dark.enabled ? "light dark" : "light";
	return `<!DOCTYPE html>
<html lang="${getEmailLanguage(newsletter)}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="${schemes}">
<meta name="supported-color-schemes" content="${schemes}">
<title>${escapeHtml(subject)}</title>
<style>
:root { color-scheme: ${schemes}; supported-color-schemes: ${schemes}; }
.body a { color: ${light.accent}; }
.body img { max-width: 100%; height: auto; border-radius: 8px; }
.body h1, .body h2, .body h3 { ${headingStyle(theme, light)} line-height: 1.25; margin: 32px 0 12px; }
.body p, .body ul, .body ol { margin: 0 0 16px; }
.body li { margin: 0 0 10px; }
.body blockquote { margin: 0 0 16px; padding-left: 16px; border-left: 3px solid ${light.line}; color: ${light.muted}; }
.body code { font-family: ${CODE_FONT_STACK}; font-size: 14px; background: ${light.box}; padding: 2px 4px; border-radius: 4px; }
.body hr { border: 0; border-top: 1px solid ${light.line}; margin: 32px 0; }
@media (max-width: 480px) { .pad { padding: 20px 10px 32px !important; } .inset { padding-left: 24px !important; padding-right: 24px !important; } .title { font-size: 26px !important; line-height: 32px !important; } }
${dark.enabled ? darkStyles(theme, body.includes('<a class="button"')) : ""}
</style>
</head>
<body class="page" bgcolor="${light.page}" style="margin:0;padding:0;background:${light.page};">
${preheaderHtml(previewText)}
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" class="page" bgcolor="${light.page}" style="background:${light.page};">
<tr><td align="center" class="pad" style="padding:32px 16px 44px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" class="col" style="max-width:600px;font-family:${bodyFont};font-size:16px;line-height:26px;color:${light.text};">
${column}
${footer}
</table>
</td></tr>
</table>
</body>
</html>`;
}

// The whole email in a look. `look` is what getEmailLook returned; the web version has no subscriber footer.
// isConfirmation: the confirmation email's footer doesn't say its reader subscribed (upstream 8eaae67).
export function renderLookHtml({ bodyHtml, subject, previewText, newsletter, unsubscribeUrl, webUrl, isWebVersion, look, author = null, isConfirmation = false }) {
	const footer = isWebVersion ? "" : footerHtml({ newsletter, unsubscribeUrl, theme: look, isConfirmation });
	return wrapThemedBody({ bodyHtml, subject, previewText, footer, webUrl, author, theme: look, newsletter });
}
