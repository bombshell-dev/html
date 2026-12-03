// Tree construction's element categories (https://html.spec.whatwg.org/multipage/parsing.html#tree-construction).
// scripts/gen/atoms.mjs folds them into one u32 per atom id, so every set-membership test in engine/tree.zena is a
// load and a mask. These sets are the HTML parser's, so they live apart from names.mjs, which the CSS engine shares.
//
// A camelCase name means the atom of that foreign-content spelling (names.mjs gives it its own id).

const words = (s) => s.split(/\s+/).filter(Boolean);

/**
 * Bits 0-15, so at most 16 entries. SPECIAL through BREAKOUT describe HTML elements (or, for BREAKOUT, start tag
 * names); the MATHML_ and SVG_ bits mark the names that are special in those namespaces.
 */
export const BITS = {
	SPECIAL:
		words(`address applet area article aside base basefont bgsound blockquote body br button caption center
	col colgroup dd details dir div dl dt embed fieldset figcaption figure footer form frame frameset h1 h2 h3 h4 h5 h6
	head header hgroup hr html iframe img input keygen li link listing main marquee menu meta nav noembed noframes
	noscript object ol p param plaintext pre script search section select source style summary table tbody td template
	textarea tfoot th thead title tr track ul wbr xmp`),
	FORMATTING: words('a b big code em font i nobr s small strike strong tt u'),
	SCOPE: words('applet caption html table td th marquee object select template'),
	LIST_SCOPE: words('ol ul'),
	BUTTON_SCOPE: words('button'),
	TABLE_SCOPE: words('html table template'),
	IMPLIED_END: words('dd dt li optgroup option p rb rp rt rtc'),
	THOROUGH: words('caption colgroup tbody td tfoot th thead tr'),
	// Insertion targets that trigger foster parenting.
	FOSTER: words('table tbody tfoot thead tr'),
	HEADING: words('h1 h2 h3 h4 h5 h6'),
	// Tags the table modes handle themselves; any other tag goes straight to "in body" from "in cell" and "in caption".
	TABLE_TAG: words('body caption col colgroup html table tbody td tfoot th thead tr'),
	// Start tags that break out of foreign content (font only with color, face or size).
	BREAKOUT:
		words(`b big blockquote body br center code dd div dl dt em embed h1 h2 h3 h4 h5 h6 head hr i img li
	listing menu meta nobr ol p pre ruby s small span strong strike sub sup table tt u ul var`),
	MATHML_SPECIAL: words('mi mo mn ms mtext annotation-xml'),
	MATHML_TEXT_IP: words('mi mo mn ms mtext'),
	SVG_SPECIAL: words('foreignObject desc title'),
	// Context elements whose fragment parse does not run plain "in body" rules: the reset insertion mode is another
	// mode, or (select) the input start tag is ignored. The innerHTML fast path (engine/fast.zena) skips them.
	CONTEXT_NOT_BODY: words(
		'caption colgroup frameset html select table tbody template tfoot thead tr',
	),
};

/** Bits 16-21: the "in body" start tag rule a tag takes, 0 for "any other start tag". */
export const BODY_START = {
	HTML: words('html'),
	HEAD: words('base basefont bgsound link meta noframes script style template title'),
	BODY: words('body'),
	FRAMESET: words('frameset'),
	BLOCK:
		words(`address article aside blockquote center details dialog dir div dl fieldset figcaption figure footer
	header hgroup main menu nav ol p search section summary ul`),
	HEADING: words('h1 h2 h3 h4 h5 h6'),
	PRE: words('pre listing'),
	FORM: words('form'),
	LI: words('li'),
	DDDT: words('dd dt'),
	PLAINTEXT: words('plaintext'),
	BUTTON: words('button'),
	A: words('a'),
	FORMATTING: words('b big code em font i s small strike strong tt u'),
	NOBR: words('nobr'),
	APPLET: words('applet marquee object'),
	TABLE: words('table'),
	VOID: words('area br embed img keygen wbr'),
	INPUT: words('input'),
	PARAM: words('param source track'),
	HR: words('hr'),
	IMAGE: words('image'),
	TEXTAREA: words('textarea'),
	XMP: words('xmp'),
	IFRAME: words('iframe'),
	NOEMBED: words('noembed'),
	NOSCRIPT: words('noscript'),
	SELECT: words('select'),
	OPTION: words('option'),
	OPTGROUP: words('optgroup'),
	RB: words('rb rtc'),
	RP: words('rp rt'),
	MATH: words('math'),
	SVG: words('svg'),
	IGNORE: words('caption col colgroup frame head tbody td tfoot th thead tr'),
};

/** Bits 24-31: the "in body" end tag rule a tag takes, 0 for "any other end tag". */
export const BODY_END = {
	TEMPLATE: words('template'),
	BODY: words('body'),
	HTML: words('html'),
	BLOCK:
		words(`address article aside blockquote button center details dialog dir div dl fieldset figcaption figure
	footer header hgroup listing main menu nav ol pre search section select summary ul`),
	FORM: words('form'),
	P: words('p'),
	LI: words('li'),
	DDDT: words('dd dt'),
	HEADING: words('h1 h2 h3 h4 h5 h6'),
	FORMATTING: words('a b big code em font i nobr s small strike strong tt u'),
	APPLET: words('applet marquee object'),
	BR: words('br'),
};
