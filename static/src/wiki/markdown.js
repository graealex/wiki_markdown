/* global markdownit */

let md;

function wikiLinkRule(state, silent) {
    const src = state.src;
    const pos = state.pos;
    if (src.charCodeAt(pos) !== 0x5b || src.charCodeAt(pos + 1) !== 0x5b) {
        return false;
    }
    const end = src.indexOf("]]", pos + 2);
    if (end < 0) {
        return false;
    }
    const inner = src.slice(pos + 2, end);
    if (!inner.trim() || inner.includes("\n") || inner.includes("[")) {
        return false;
    }
    if (!silent) {
        const separator = inner.indexOf("|");
        const target = (separator < 0 ? inner : inner.slice(0, separator)).trim();
        const label = (separator < 0 ? inner : inner.slice(separator + 1)).trim() || target;
        const token = state.push("wiki_link", "", 0);
        token.meta = { target, label };
    }
    state.pos = end + 2;
    return true;
}

function taskListRule(state) {
    const tokens = state.tokens;
    for (let i = 2; i < tokens.length; i++) {
        const token = tokens[i];
        if (
            token.type !== "inline" ||
            tokens[i - 1].type !== "paragraph_open" ||
            tokens[i - 2].type !== "list_item_open"
        ) {
            continue;
        }
        const first = token.children && token.children[0];
        const match = first && first.type === "text" && first.content.match(/^\[([ xX])\]\s+/);
        if (!match) {
            continue;
        }
        first.content = first.content.slice(match[0].length);
        const checkbox = new state.Token("html_inline", "", 0);
        const checked = match[1] !== " " ? " checked" : "";
        checkbox.content = `<input type="checkbox" class="form-check-input me-2" disabled${checked}/>`;
        token.children.unshift(checkbox);
        tokens[i - 2].attrJoin("class", "o_wiki_task");
    }
}

function getParser() {
    if (md) {
        return md;
    }
    md = globalThis.markdownit({ html: false, linkify: true, breaks: false });
    const escape = md.utils.escapeHtml;

    md.inline.ruler.before("link", "wiki_link", wikiLinkRule);
    md.core.ruler.after("inline", "wiki_task_list", taskListRule);

    md.renderer.rules.wiki_link = (tokens, idx, options, env) => {
        const { target, label } = tokens[idx].meta;
        const id = env.resolve ? env.resolve(target) : undefined;
        const cls = id ? "o_wiki_link" : "o_wiki_link o_wiki_link_missing";
        const idAttr = id ? ` data-wiki-id="${id}"` : "";
        return `<a href="#" class="${cls}" data-wiki-title="${escape(target)}"${idAttr}>${escape(
            label
        )}</a>`;
    };

    // ![alt](url) with an optional width: ![alt|300](url)
    md.renderer.rules.image = (tokens, idx, options, env, self) => {
        const token = tokens[idx];
        let alt = self.renderInlineAsText(token.children, options, env);
        let style = "";
        const match = alt.match(/^(.*?)\s*\|\s*(\d{1,4})$/);
        if (match) {
            alt = match[1];
            style = ` style="width:${match[2]}px"`;
        }
        const title = token.attrGet("title");
        const titleAttr = title ? ` title="${escape(title)}"` : "";
        return `<img class="o_wiki_img" loading="lazy" src="${escape(
            token.attrGet("src") || ""
        )}" alt="${escape(alt)}"${titleAttr}${style}/>`;
    };

    const defaultLinkOpen =
        md.renderer.rules.link_open ||
        ((tokens, idx, options, env, self) => self.renderToken(tokens, idx, options));
    md.renderer.rules.link_open = (tokens, idx, options, env, self) => {
        const href = tokens[idx].attrGet("href") || "";
        if (/^(https?:)?\/\//i.test(href)) {
            tokens[idx].attrSet("target", "_blank");
            tokens[idx].attrSet("rel", "noopener noreferrer");
        }
        return defaultLinkOpen(tokens, idx, options, env, self);
    };

    md.renderer.rules.table_open = () => '<table class="table table-sm table-bordered o_wiki_table">';
    return md;
}

/**
 * @param {string} source Markdown text
 * @param {{ resolve?: (title: string) => number | undefined }} [env]
 * @returns {string} HTML, safe to inject: raw HTML in the source is escaped
 */
export function renderMarkdown(source, env = {}) {
    return getParser().render(source || "", env);
}
