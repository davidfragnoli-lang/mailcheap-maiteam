// maiteam (PATCHES.md P3c): proves the email-look port renders what the old fork rendered, and that emails without a
// look render as upstream did before the port.
//
//   node tests/runners/maiteam-look-equivalence.mjs [--old-repo <path>] [--write-fixture]
//
// It extracts the old fork's renderer (lib/ at 7bdd14c, from --old-repo, default ../mailcheap-brand-correction) and
// upstream's lib/ at the upstream commit this pin is merged with (--base, default 8eaae67) into a temporary directory
// with this checkout's node_modules linked, renders every case of tests/helpers/maiteam-look-cases.mjs through them and
// through the port, and prints a JSON report:
//   - every look but the default one: the old fork's bytes, apart from P24's Outlook.com dark hooks (withOutlookLabel);
//   - the default look: upstream's email without a look, apart from the old default's ink fill on a <a data-button>;
//   - no look, with upstream's own presets: upstream's bytes;
//   - no look, with the maiteam presets (P3), which upstream doesn't have: reported, recorded as rendered.
// --write-fixture records the hashes in tests/fixtures/maiteam-look-equivalence.json, which
// tests/maiteam-email-look.test.mjs checks the port against without needing either repository. Reads nothing else and
// touches no network. Upstream's renderer changes with its releases, so each catch-up reruns this with its --base.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { NEWSLETTER, listCases, listDefaultCases, listUpstreamCases, newArguments, oldArguments } from "../helpers/maiteam-look-cases.mjs";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const OLD_COMMIT = "7bdd14c";
const MAITEAM_PRESETS = ["maiteam", "fortuna", "landing"];
const OLD_FILES = ["lib/email-theme.js", "lib/render-email.js", "lib/callouts.js", "lib/clean-html.js", "lib/markdown.js"];
const FIXTURE = join(ROOT, "tests/fixtures/maiteam-look-equivalence.json");

const args = process.argv.slice(2);
const oldRepo = resolve(ROOT, args.includes("--old-repo") ? args[args.indexOf("--old-repo") + 1] : "../mailcheap-brand-correction");
const shouldWriteFixture = args.includes("--write-fixture");
const BASE_COMMIT = args.includes("--base") ? args[args.indexOf("--base") + 1] : "8eaae67";
// The default look's one change to upstream's email: a marked button gets the ink fill.
const withUpstreamButtons = (html) => html.replace(/<a class="button" style="[^"]*" href="([^"]*)">([^<]*)<\/a>/g, '<a href="$1" data-button>$2</a>');
// P24 (QI-29155): the one departure from the old fork's bytes, in Outlook.com's dark hooks only. Outlook draws its own
// fill under the button, so the [data-ogsc] label is the light one written inline on the button, the [data-ogsb] button
// fill goes, and `body` leaves the [data-ogsb] page rule (Outlook reads it as `div`).
const withOutlookLabel = (html) => {
	const label = html.match(/<a class="button" style="[^"]*?;color:(#[0-9a-f]{3,8});/i)?.[1];
	return html
		.replace(/(\[data-ogsc\] \.body a\.button \{ color: )#[0-9a-f]{3,8}( !important; \})/i, (match, start, end) => `${start}${label}${end}`)
		.replace("[data-ogsb] body, [data-ogsb] .page {", "[data-ogsb] .page {")
		.replace(/\n\[data-ogsb\] \.body a\.button \{ background: #[0-9a-f]{3,8} !important; \}/i, "");
};

function extract(repo, commit, paths, into) {
	mkdirSync(into, { recursive: true });
	const archive = execFileSync("git", ["-C", repo, "archive", "--format=tar", commit, ...paths], { maxBuffer: 64 * 1024 * 1024 });
	execFileSync("tar", ["-x", "-C", into], { input: archive });
	writeFileSync(join(into, "package.json"), JSON.stringify({ type: "module" }));
	symlinkSync(join(ROOT, "node_modules"), join(into, "node_modules"), "dir");
	return into;
}

function sha256(value) {
	return createHash("sha256").update(value).digest("hex");
}

// Where two outputs part, with a little of each around it.
function firstDifference(a, b) {
	let index = 0;
	while (index < a.length && index < b.length && a[index] === b[index]) index += 1;
	return { index, old: a.slice(Math.max(0, index - 40), index + 80), new: b.slice(Math.max(0, index - 40), index + 80) };
}

function compare(id, before, after) {
	const html = before.html === after.html;
	const text = before.text === after.text;
	return { id, identical: html && text, html, text, ...(!html && { htmlDifference: firstDifference(before.html, after.html) }), ...(!text && { textDifference: firstDifference(before.text, after.text) }) };
}

const scratch = mkdtempSync(join(tmpdir(), "maiteam-look-equivalence-"));
try {
	const oldDir = extract(oldRepo, OLD_COMMIT, OLD_FILES, join(scratch, "old"));
	const baseDir = extract(ROOT, BASE_COMMIT, ["lib"], join(scratch, "base"));
	const oldRender = (await import(pathToFileURL(join(oldDir, "lib/render-email.js")).href)).renderEmail;
	const baseRender = (await import(pathToFileURL(join(baseDir, "lib/render-email.js")).href)).renderEmail;
	const newRender = (await import(pathToFileURL(join(ROOT, "lib/render-email.js")).href)).renderEmail;

	const lookResults = listCases().map((testCase) => {
		const old = oldRender(oldArguments(testCase));
		const before = { ...old, html: withOutlookLabel(old.html) };
		const after = newRender(newArguments(testCase));
		return { ...compare(testCase.id, before, after), hashes: { html: sha256(before.html), text: sha256(before.text) } };
	});

	// The default look is upstream's own email, plus the old default's ink fill on a <a data-button>.
	const defaultResults = listDefaultCases().map((testCase) => {
		const { previewScheme, ...upstreamInput } = testCase.input;
		const after = newRender(newArguments(testCase));
		const upstream = baseRender({ ...upstreamInput, newsletter: NEWSLETTER });
		return {
			...compare(testCase.id, upstream, { ...after, html: withUpstreamButtons(after.html) }),
			filledButtons: (after.html.match(/<a class="button"/g) ?? []).length,
			hashes: { html: sha256(after.html), text: sha256(after.text) },
		};
	});
	const defaultLook = {
		cases: defaultResults.length,
		identicalToUpstreamApartFromButtons: defaultResults.filter((result) => result.identical).length,
		different: defaultResults.filter((result) => !result.identical).map(({ hashes, ...result }) => result),
	};

	const isMaiteamPreset = (id) => MAITEAM_PRESETS.includes(id.split("/")[0]);
	const upstreamResults = listUpstreamCases()
		.filter(({ id }) => !isMaiteamPreset(id))
		.map(({ id, input }) => {
			const before = baseRender(input);
			const after = newRender(input);
			return { ...compare(id, before, after), hashes: { html: sha256(before.html), text: sha256(before.text) } };
		});
	const presetResults = listUpstreamCases()
		.filter(({ id }) => isMaiteamPreset(id))
		.map(({ id, input }) => {
			const after = newRender(input);
			return { id, hashes: { html: sha256(after.html), text: sha256(after.text) } };
		});

	const summarize = (results) => ({
		cases: results.length,
		identical: results.filter((result) => result.identical).length,
		different: results.filter((result) => !result.identical).map(({ hashes, ...result }) => result),
	});
	const report = {
		oldFork: { commit: OLD_COMMIT, ...summarize(lookResults) },
		defaultLook,
		upstreamWithoutLook: { commit: BASE_COMMIT, ...summarize(upstreamResults) },
		maiteamPresetsWithoutLook: { cases: presetResults.length, recorded: presetResults.map(({ id }) => id) },
	};
	if (shouldWriteFixture) {
		mkdirSync(join(ROOT, "tests/fixtures"), { recursive: true });
		const fixture = {
			about: `sha256 per case: the old fork's output (${OLD_COMMIT}) for each look, with P24's Outlook.com label; the port's for the default look (upstream ${BASE_COMMIT}'s email apart from the button fill) and for the maiteam presets without a look; upstream's (${BASE_COMMIT}) for every other case without a look. Written by tests/runners/maiteam-look-equivalence.mjs --write-fixture`,
			looks: Object.fromEntries([...lookResults, ...defaultResults].map(({ id, hashes }) => [id, hashes])),
			upstream: Object.fromEntries([...upstreamResults, ...presetResults].map(({ id, hashes }) => [id, hashes])),
		};
		writeFileSync(FIXTURE, `${JSON.stringify(fixture, null, "\t")}\n`);
		report.fixture = "tests/fixtures/maiteam-look-equivalence.json";
	}
	console.log(JSON.stringify(report, null, 2));
	const failed = report.oldFork.different.length > 0 || report.upstreamWithoutLook.different.length > 0 || defaultLook.different.length > 0;
	process.exitCode = failed ? 1 : 0;
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
