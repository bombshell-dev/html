// The atom name list: every tag and attribute name the HTML and CSS engines intern. scripts/gen/atoms.mjs builds the
// engine's table from it, and the CSS engine's generator will read the same list, so both agree on every id.
//
// An atom's id is its position in NAMES (from 1; an adjusted entry takes two ids, its lowercase name then its
// foreign-content spelling). Ids are stable once published: append new entries to the end of NAMES, never insert,
// reorder or remove. A name appears once even when it is both a tag and an attribute name.

/** Adjustment flags: the spec's "adjust SVG tag name", "adjust SVG attributes" and "adjust MathML attributes". */
export const ADJUST = { SVG_TAG: 1, SVG_ATTR: 2, MATHML_ATTR: 4 };

/** Namespaces of the spec's "adjust foreign attributes" table. */
export const NS = { XLINK: 1, XML: 2, XMLNS: 3 };

const words = (s) => s.split(/\s+/).filter(Boolean);
const adjusted = (flags) => (s) => words(s).map((name) => ({ name, adjust: flags }));
const foreign = (ns) => (s) => words(s).map((name) => ({ name, ns }));

/**
 * Each entry is a lowercase name, `{ name, adjust }` for a name foreign content re-cases (written as it appears on
 * the element), or `{ name, ns }` for a namespaced foreign attribute.
 */
export const NAMES = [
	// HTML elements.
	...words(`a abbr acronym address applet area article aside audio b base basefont bdi bdo bgsound big blink
	blockquote body br button canvas caption center cite code col colgroup data datalist dd del details dfn dialog dir
	div dl dt em embed fieldset figcaption figure font footer form frame frameset h1 h2 h3 h4 h5 h6 head header hgroup
	hr html i iframe image img input ins isindex kbd keygen label legend li link listing main map mark marquee menu
	menuitem meta meter nav nobr noembed noframes noscript object ol optgroup option output p param picture plaintext
	pre progress q rb rp rt rtc ruby s samp script search section select selectedcontent slot small source spacer span
	strike strong style sub summary sup table tbody td template textarea tfoot th thead time title tr track tt u ul var
	video wbr xmp`),
	// SVG elements.
	...words(`svg g path rect circle ellipse line polyline polygon text tspan defs use symbol mask pattern stop filter
	marker desc animate set view switch metadata mpath`),
	// MathML elements.
	...words(`math mi mo mn ms mtext mglyph malignmark annotation-xml annotation semantics mrow mfrac msqrt mroot msup
	msub msubsup munder mover munderover mmultiscripts mprescripts none mtable mtr mtd mspace mstyle merror mpadded
	mphantom menclose maction`),
	// HTML attributes.
	...words(`accept accept-charset accesskey action align alink allow allowfullscreen alt archive async autocapitalize
	autocomplete autofocus autoplay background bgcolor border charset checked class classid clear codebase color cols
	colspan content contenteditable controls coords crossorigin datetime decoding default defer dirname disabled
	download draggable enctype encoding enterkeyhint face fetchpriority for formaction formenctype formmethod
	formnovalidate formtarget frameborder headers height hidden high href hreflang http-equiv id inert inputmode
	integrity is ismap itemid itemprop itemref itemscope itemtype kind lang language list loading loop low max
	maxlength media method min minlength multiple muted name nomodule nonce noshade novalidate nowrap open optimum part
	ping placeholder playsinline popover popovertarget popovertargetaction poster preload readonly referrerpolicy rel
	required rev reversed role rows rowspan sandbox scope scrolling selected shadowrootmode shape size sizes spellcheck
	src srcdoc srclang srcset start step tabindex target translate type usemap valign value width wrap`),
	// SVG attributes.
	...words(
		`d x y x1 x2 y1 y2 cx cy r rx ry dx dy fill stroke stroke-width transform points opacity offset version`,
	),
	// Foreign attributes.
	...foreign(NS.XLINK)(
		'xlink:actuate xlink:arcrole xlink:href xlink:role xlink:show xlink:title xlink:type',
	),
	...foreign(NS.XML)('xml:lang xml:space'),
	...foreign(NS.XMLNS)('xmlns xmlns:xlink'),
	// SVG elements foreign content re-cases.
	...adjusted(
		ADJUST.SVG_TAG,
	)(`altGlyph altGlyphDef altGlyphItem animateColor animateMotion animateTransform
	clipPath feBlend feColorMatrix feComponentTransfer feComposite feConvolveMatrix feDiffuseLighting
	feDisplacementMap feDistantLight feDropShadow feFlood feFuncA feFuncB feFuncG feFuncR feGaussianBlur feImage
	feMerge feMergeNode feMorphology feOffset fePointLight feSpecularLighting feSpotLight feTile feTurbulence
	foreignObject`),
	{ name: 'glyphRef', adjust: ADJUST.SVG_TAG | ADJUST.SVG_ATTR },
	...adjusted(ADJUST.SVG_TAG)('linearGradient radialGradient textPath'),
	// SVG attributes foreign content re-cases.
	...adjusted(
		ADJUST.SVG_ATTR,
	)(`attributeName attributeType baseFrequency baseProfile calcMode clipPathUnits
	diffuseConstant edgeMode filterUnits gradientTransform gradientUnits kernelMatrix kernelUnitLength keyPoints
	keySplines keyTimes lengthAdjust limitingConeAngle markerHeight markerUnits markerWidth maskContentUnits maskUnits
	numOctaves pathLength patternContentUnits patternTransform patternUnits pointsAtX pointsAtY pointsAtZ
	preserveAlpha preserveAspectRatio primitiveUnits refX refY repeatCount repeatDur requiredExtensions
	requiredFeatures specularConstant specularExponent spreadMethod startOffset stdDeviation stitchTiles surfaceScale
	systemLanguage tableValues targetX targetY textLength viewBox viewTarget xChannelSelector yChannelSelector
	zoomAndPan`),
	// MathML attributes foreign content re-cases.
	...adjusted(ADJUST.MATHML_ATTR)('definitionURL'),
];
