import { Component, markup, onMounted, onWillStart, onWillUnmount, proxy, signal, useProps } from "@odoo/owl";

import { ConfirmationDialog } from "@web/core/confirmation_dialog/confirmation_dialog";
import { Dropdown } from "@web/core/dropdown/dropdown";
import { DropdownItem } from "@web/core/dropdown/dropdown_item";
import { useFileViewer } from "@web/core/file_viewer/file_viewer_hook";
import { deserializeDateTime, formatDateTime } from "@web/core/l10n/dates";
import { _t } from "@web/core/l10n/translation";
import { registry } from "@web/core/registry";
import { useService } from "@web/core/utils/hooks";
import { standardActionServiceProps } from "@web/webclient/actions/action_plugin";

import { renderMarkdown } from "./markdown";

const PAGE_FIELDS = ["name", "body_md", "parent_id", "write_date", "write_uid"];
const STORAGE_LAST_PAGE = "wiki_markdown.last_page";
const STORAGE_COLLAPSED = "wiki_markdown.collapsed";
const STORAGE_PREVIEW = "wiki_markdown.preview";

function fileToBase64(file) {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result.slice(reader.result.indexOf(",") + 1));
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(file);
    });
}

function readStorage(key, fallback) {
    try {
        const value = window.localStorage.getItem(key);
        return value === null ? fallback : JSON.parse(value);
    } catch {
        return fallback;
    }
}

function writeStorage(key, value) {
    try {
        window.localStorage.setItem(key, JSON.stringify(value));
    } catch {
        // storage unavailable: the setting is simply not remembered
    }
}

export class Wiki extends Component {
    static template = "wiki_markdown.Wiki";
    static components = { Dropdown, DropdownItem };

    props = useProps(standardActionServiceProps);

    editorRef = signal.ref();
    titleRef = signal.ref();
    imageInputRef = signal.ref();
    importInputRef = signal.ref();

    setup() {
        this.orm = useService("orm");
        this.dialog = useService("dialog");
        this.notification = useService("notification");
        this.fileViewer = useFileViewer();

        this.titleIndex = new Map();
        this.previewTimer = null;
        this.searchTimer = null;

        this.state = proxy({
            pages: [],
            collapsed: readStorage(STORAGE_COLLAPSED, {}),
            pageId: false,
            page: null,
            backlinks: [],
            mode: "read",
            draft: { name: "", body: "", parentId: false },
            previewSource: "",
            showPreview: readStorage(STORAGE_PREVIEW, true),
            isNew: false,
            uploading: 0,
            saving: false,
            search: "",
            searchResults: null,
            revisions: [],
            revisionId: false,
            revision: null,
            diff: [],
            revisionTab: "diff",
        });

        this.onBeforeUnload = (ev) => {
            if (this.isDirty) {
                ev.preventDefault();
                ev.returnValue = "";
            }
        };

        onWillStart(async () => {
            await this.loadPages();
            const wanted = this.props.resId || readStorage(STORAGE_LAST_PAGE, false);
            const first =
                this.state.pages.find((page) => page.id === wanted) ||
                this.state.pages.find((page) => !page.parent_id) ||
                this.state.pages[0];
            if (first) {
                await this.loadPage(first.id);
            }
        });
        onMounted(() => {
            window.addEventListener("beforeunload", this.onBeforeUnload);
            this.pushUrl();
        });
        onWillUnmount(() => {
            window.removeEventListener("beforeunload", this.onBeforeUnload);
            window.clearTimeout(this.previewTimer);
            window.clearTimeout(this.searchTimer);
        });
    }

    // ------------------------------------------------------------------
    // Data
    // ------------------------------------------------------------------

    async loadPages() {
        const pages = await this.orm.searchRead("wiki.page", [], ["name", "parent_id", "sequence"], {
            order: "sequence, name, id",
        });
        this.titleIndex = new Map(pages.map((page) => [page.name.trim().toLowerCase(), page.id]));
        this.state.pages = pages;
    }

    async loadPage(id) {
        const [page] = await this.orm.read("wiki.page", [id], PAGE_FIELDS);
        if (!page) {
            return false;
        }
        this.state.page = page;
        this.state.pageId = page.id;
        this.state.mode = "read";
        this.state.isNew = false;
        this.state.backlinks = [];
        writeStorage(STORAGE_LAST_PAGE, page.id);
        this.expandAncestors(page.id);
        this.orm.call("wiki.page", "get_backlinks", [[page.id]]).then((backlinks) => {
            if (this.state.pageId === page.id) {
                this.state.backlinks = backlinks;
            }
        });
        return true;
    }

    pushUrl() {
        if (this.state.pageId) {
            this.props.updateActionState?.({ resId: this.state.pageId });
        }
    }

    resolveTitle(title) {
        return this.titleIndex.get(title.trim().toLowerCase());
    }

    // ------------------------------------------------------------------
    // Getters used by the template
    // ------------------------------------------------------------------

    get pageById() {
        return new Map(this.state.pages.map((page) => [page.id, page]));
    }

    get childrenByParent() {
        const result = new Map();
        for (const page of this.state.pages) {
            const parentId = page.parent_id ? page.parent_id[0] : false;
            if (!result.has(parentId)) {
                result.set(parentId, []);
            }
            result.get(parentId).push(page);
        }
        return result;
    }

    /** Pages in tree order with their depth; folded branches are left out. */
    flatten({ respectFolding = true, exclude = false } = {}) {
        const children = this.childrenByParent;
        const nodes = [];
        const walk = (parentId, depth) => {
            for (const page of children.get(parentId) || []) {
                if (page.id === exclude) {
                    continue;
                }
                const hasChildren = children.has(page.id);
                const folded = Boolean(this.state.collapsed[page.id]);
                nodes.push({ page, depth, hasChildren, folded });
                if (hasChildren && !(respectFolding && folded)) {
                    walk(page.id, depth + 1);
                }
            }
        };
        walk(false, 0);
        return nodes;
    }

    get treeNodes() {
        return this.flatten();
    }

    get parentOptions() {
        return this.flatten({ respectFolding: false, exclude: this.state.pageId }).map((node) => ({
            id: node.page.id,
            label: "\u00a0\u00a0\u00a0".repeat(node.depth) + node.page.name,
        }));
    }

    get breadcrumbs() {
        const pages = this.pageById;
        const result = [];
        let current = pages.get(this.state.pageId);
        while (current && current.parent_id) {
            current = pages.get(current.parent_id[0]);
            if (current) {
                result.unshift(current);
            }
        }
        return result;
    }

    get subpages() {
        return this.childrenByParent.get(this.state.pageId) || [];
    }

    get pageHtml() {
        return this.toHtml(this.state.page?.body_md);
    }

    get previewHtml() {
        return this.toHtml(this.state.previewSource);
    }

    get revisionHtml() {
        return this.toHtml(this.state.revision?.body_md);
    }

    toHtml(source) {
        // the page list is read so that links are re-resolved when it changes
        void this.state.pages.length;
        return markup(renderMarkdown(source || "", { resolve: (title) => this.resolveTitle(title) }));
    }

    get lastEdited() {
        const page = this.state.page;
        if (!page || !page.write_date) {
            return "";
        }
        const date = formatDateTime(deserializeDateTime(page.write_date));
        return page.write_uid
            ? _t("Last edited %(date)s by %(user)s", { date, user: page.write_uid[1] })
            : _t("Last edited %(date)s", { date });
    }

    get isDirty() {
        const { mode, draft, page } = this.state;
        if (mode !== "edit" || !page) {
            return false;
        }
        return (
            draft.name !== page.name ||
            draft.body !== (page.body_md || "") ||
            draft.parentId !== (page.parent_id ? page.parent_id[0] : false)
        );
    }

    formatDate(value) {
        return value ? formatDateTime(deserializeDateTime(value)) : "";
    }

    // ------------------------------------------------------------------
    // Navigation
    // ------------------------------------------------------------------

    confirm(body, { title, confirmLabel, confirmClass } = {}) {
        return new Promise((resolve) => {
            this.dialog.add(ConfirmationDialog, {
                title: title || _t("Confirmation"),
                body,
                confirmLabel: confirmLabel || _t("Ok"),
                confirmClass: confirmClass || "btn-primary",
                cancelLabel: _t("Cancel"),
                confirm: () => resolve(true),
                cancel: () => resolve(false),
                dismiss: () => resolve(false),
            });
        });
    }

    /** @returns {Promise<boolean>} false when the user keeps editing */
    async leaveEditor() {
        if (this.state.mode !== "edit") {
            return true;
        }
        if (this.isDirty) {
            const discard = await this.confirm(_t("This page has unsaved changes. Discard them?"), {
                confirmLabel: _t("Discard changes"),
                confirmClass: "btn-danger",
            });
            if (!discard) {
                return false;
            }
        }
        if (this.state.isNew) {
            await this.orm.unlink("wiki.page", [this.state.pageId]);
            this.state.isNew = false;
            await this.loadPages();
        }
        this.state.mode = "read";
        return true;
    }

    async openPage(id) {
        if (!(await this.leaveEditor())) {
            return;
        }
        if (!this.pageById.has(id)) {
            await this.loadPages();
        }
        if (await this.loadPage(id)) {
            this.pushUrl();
        }
    }

    async openFirstPage(preferredId = false) {
        const pages = this.state.pages;
        const target =
            pages.find((page) => page.id === preferredId) || pages.find((page) => !page.parent_id) || pages[0];
        if (target) {
            await this.loadPage(target.id);
            this.pushUrl();
        } else {
            this.state.page = null;
            this.state.pageId = false;
            this.state.mode = "read";
        }
    }

    toggleFold(id) {
        const collapsed = { ...this.state.collapsed };
        if (collapsed[id]) {
            delete collapsed[id];
        } else {
            collapsed[id] = true;
        }
        this.state.collapsed = collapsed;
        writeStorage(STORAGE_COLLAPSED, collapsed);
    }

    expandAncestors(id) {
        const pages = this.pageById;
        const collapsed = { ...this.state.collapsed };
        let changed = false;
        let current = pages.get(id);
        while (current && current.parent_id) {
            const parentId = current.parent_id[0];
            if (collapsed[parentId]) {
                delete collapsed[parentId];
                changed = true;
            }
            current = pages.get(parentId);
        }
        if (changed) {
            this.state.collapsed = collapsed;
            writeStorage(STORAGE_COLLAPSED, collapsed);
        }
    }

    onSearchInput(ev) {
        const query = ev.target.value;
        this.state.search = query;
        window.clearTimeout(this.searchTimer);
        if (!query.trim()) {
            this.state.searchResults = null;
            return;
        }
        this.searchTimer = window.setTimeout(async () => {
            const term = query.trim();
            const results = await this.orm.searchRead(
                "wiki.page",
                ["|", ["name", "ilike", term], ["body_md", "ilike", term]],
                ["name"],
                { limit: 50, order: "name" }
            );
            if (this.state.search === query) {
                this.state.searchResults = results;
            }
        }, 250);
    }

    clearSearch() {
        this.state.search = "";
        this.state.searchResults = null;
    }

    async onContentClick(ev) {
        const image = ev.target.closest("img.o_wiki_img");
        if (image && !image.closest("a")) {
            ev.preventDefault();
            this.openImage(image);
            return;
        }
        const link = ev.target.closest("a.o_wiki_link");
        if (!link) {
            return;
        }
        ev.preventDefault();
        if (this.state.mode !== "read") {
            return;
        }
        if (link.dataset.wikiId) {
            await this.openPage(Number(link.dataset.wikiId));
            return;
        }
        const title = link.dataset.wikiTitle;
        const create = await this.confirm(
            _t('The page "%s" does not exist yet. Create it?', title),
            { confirmLabel: _t("Create page") }
        );
        if (create) {
            await this.newPage(this.state.pageId, title);
        }
    }

    /** Show a picture of the page in Odoo's viewer (zoom, rotate, download). */
    openImage(image) {
        const content = image.closest(".o_wiki_content");
        const images = [...content.querySelectorAll("img.o_wiki_img")].filter((img) => !img.closest("a"));
        const files = images.map((img) => {
            const source = img.currentSrc || img.src;
            const attachment = (img.getAttribute("src") || "").match(/^\/web\/(?:image|content)\/(\d+)/);
            return {
                name: img.alt || _t("Image"),
                defaultSource: source,
                downloadUrl: attachment ? `/web/content/${attachment[1]}?download=true` : source,
                mimetype: "image/*",
                isImage: true,
                isViewable: true,
            };
        });
        this.fileViewer.open(files[images.indexOf(image)], files);
    }

    // ------------------------------------------------------------------
    // Editing
    // ------------------------------------------------------------------

    async newPage(parentId = false, title = "") {
        if (!(await this.leaveEditor())) {
            return;
        }
        const id = await this.orm.call("wiki.page", "create_page", [], {
            title,
            parent_id: parentId || false,
        });
        await this.loadPages();
        await this.loadPage(id);
        this.pushUrl();
        this.startEdit();
        this.state.isNew = true;
        this.focusWhenReady(this.titleRef, true);
    }

    /** Focus an element that is only rendered after the next patch. */
    focusWhenReady(ref, select = false, tries = 30) {
        const tick = () => {
            const el = ref();
            if (el) {
                el.focus();
                if (select) {
                    el.select();
                }
            } else if (tries-- > 0) {
                window.requestAnimationFrame(tick);
            }
        };
        window.requestAnimationFrame(tick);
    }

    startEdit() {
        const page = this.state.page;
        this.state.draft = {
            name: page.name,
            body: page.body_md || "",
            parentId: page.parent_id ? page.parent_id[0] : false,
        };
        this.state.previewSource = this.state.draft.body;
        this.state.mode = "edit";
        this.focusWhenReady(this.editorRef);
    }

    async cancelEdit() {
        const pageId = this.state.pageId;
        const parentId = this.state.page?.parent_id ? this.state.page.parent_id[0] : false;
        const wasNew = this.state.isNew;
        if (!(await this.leaveEditor())) {
            return;
        }
        if (wasNew) {
            await this.openFirstPage(parentId);
        } else {
            await this.loadPage(pageId);
        }
    }

    async save() {
        if (this.state.saving) {
            return;
        }
        const { draft, page } = this.state;
        const name = draft.name.trim();
        if (!name) {
            this.notification.add(_t("Please enter a title."), { type: "warning" });
            this.titleRef()?.focus();
            return;
        }
        this.state.saving = true;
        try {
            const [current] = await this.orm.read("wiki.page", [page.id], ["write_date"]);
            if (current && current.write_date !== page.write_date && !this.state.isNew) {
                const overwrite = await this.confirm(
                    _t(
                        "This page was changed by someone else while you were editing it. Save anyway? The other version stays available in the history."
                    ),
                    { confirmLabel: _t("Save anyway") }
                );
                if (!overwrite) {
                    return;
                }
            }
            await this.orm.write("wiki.page", [page.id], {
                name,
                body_md: draft.body,
                parent_id: draft.parentId || false,
            });
            await this.loadPages();
            await this.loadPage(page.id);
        } finally {
            this.state.saving = false;
        }
    }

    async deletePage() {
        const page = this.state.page;
        const confirmed = await this.confirm(
            _t('Delete the page "%s" with its history and embedded files? Subpages move up one level.', page.name),
            { title: _t("Delete page"), confirmLabel: _t("Delete"), confirmClass: "btn-danger" }
        );
        if (!confirmed) {
            return;
        }
        const parentId = page.parent_id ? page.parent_id[0] : false;
        await this.orm.unlink("wiki.page", [page.id]);
        await this.loadPages();
        await this.openFirstPage(parentId);
    }

    onParentChange(ev) {
        this.state.draft.parentId = Number(ev.target.value) || false;
    }

    onEditorInput() {
        window.clearTimeout(this.previewTimer);
        this.previewTimer = window.setTimeout(() => {
            this.state.previewSource = this.state.draft.body;
        }, 120);
    }

    togglePreview() {
        this.state.showPreview = !this.state.showPreview;
        writeStorage(STORAGE_PREVIEW, this.state.showPreview);
    }

    setBody(value) {
        this.state.draft.body = value;
        this.state.previewSource = value;
    }

    /** Wrap the selection, or insert `placeholder` wrapped and selected. */
    wrapSelection(before, after = "", placeholder = "") {
        const el = this.editorRef();
        if (!el) {
            return;
        }
        const start = el.selectionStart;
        const end = el.selectionEnd;
        const selected = el.value.slice(start, end) || placeholder;
        el.setRangeText(before + selected + after, start, end, "end");
        el.selectionStart = start + before.length;
        el.selectionEnd = start + before.length + selected.length;
        el.focus();
        this.setBody(el.value);
    }

    insertAtCursor(text) {
        const el = this.editorRef();
        if (!el) {
            return;
        }
        el.setRangeText(text, el.selectionStart, el.selectionEnd, "end");
        el.focus();
        this.setBody(el.value);
    }

    /** Put `prefix` in front of every selected line. */
    prefixLines(prefix) {
        const el = this.editorRef();
        if (!el) {
            return;
        }
        const value = el.value;
        const start = value.lastIndexOf("\n", el.selectionStart - 1) + 1;
        let end = value.indexOf("\n", el.selectionEnd);
        if (end < 0) {
            end = value.length;
        }
        const block = value
            .slice(start, end)
            .split("\n")
            .map((line) => prefix + line)
            .join("\n");
        el.setRangeText(block, start, end, "end");
        el.focus();
        this.setBody(el.value);
    }

    formatBold() {
        this.wrapSelection("**", "**", _t("bold text"));
    }

    formatItalic() {
        this.wrapSelection("*", "*", _t("italic text"));
    }

    formatCode() {
        this.wrapSelection("`", "`", _t("code"));
    }

    formatLink() {
        this.wrapSelection("[", "](https://)", _t("link text"));
    }

    formatWikiLink() {
        this.wrapSelection("[[", "]]", _t("Page title"));
    }

    insertTable() {
        const column = (index) => _t("Column %s", index);
        this.insertAtCursor(`\n| ${column(1)} | ${column(2)} |\n| --- | --- |\n|  |  |\n`);
    }

    onEditorKeydown(ev) {
        const modifier = ev.ctrlKey || ev.metaKey;
        const key = ev.key.toLowerCase();
        if (modifier && key === "s") {
            ev.preventDefault();
            this.save();
        } else if (modifier && key === "b") {
            ev.preventDefault();
            this.formatBold();
        } else if (modifier && key === "i") {
            ev.preventDefault();
            this.formatItalic();
        } else if (modifier && key === "k") {
            ev.preventDefault();
            this.formatLink();
        } else if (ev.key === "Tab" && !modifier && !ev.altKey && ev.target === this.editorRef()) {
            ev.preventDefault();
            if (ev.shiftKey) {
                return;
            }
            this.insertAtCursor("    ");
        }
    }

    onTitleKeydown(ev) {
        if (ev.key === "Enter") {
            ev.preventDefault();
            this.editorRef()?.focus();
        } else {
            this.onEditorKeydown(ev);
        }
    }

    // ------------------------------------------------------------------
    // Images and other embedded files
    // ------------------------------------------------------------------

    async uploadFiles(files) {
        for (const file of files) {
            this.state.uploading++;
            try {
                const isImage = file.type.startsWith("image/");
                let name = file.name || "file";
                if (isImage && /^image\.\w+$/i.test(name)) {
                    // screenshots pasted from the clipboard are all called image.png
                    const stamp = new Date().toISOString().slice(0, 19).replace(/[-:T]/g, "");
                    name = `screenshot-${stamp}${name.slice(name.lastIndexOf("."))}`;
                }
                const attachment = await this.orm.call("wiki.page", "attach_file", [[this.state.pageId]], {
                    name,
                    data: await fileToBase64(file),
                });
                const label = attachment.name.replace(/[[\]]/g, "");
                const text = attachment.is_image
                    ? `![${label.replace(/\.[^.]+$/, "")}](${attachment.url})`
                    : `[${label}](${attachment.url})`;
                this.insertAtCursor(text + "\n");
            } finally {
                this.state.uploading--;
            }
        }
    }

    onPaste(ev) {
        const files = [...(ev.clipboardData?.files || [])];
        if (files.length) {
            ev.preventDefault();
            this.uploadFiles(files);
        }
    }

    onDrop(ev) {
        const files = [...(ev.dataTransfer?.files || [])];
        if (files.length) {
            ev.preventDefault();
            this.uploadFiles(files);
        }
    }

    onDragOver(ev) {
        if ([...(ev.dataTransfer?.types || [])].includes("Files")) {
            ev.preventDefault();
        }
    }

    pickImage() {
        this.imageInputRef()?.click();
    }

    onImagePicked(ev) {
        const files = [...ev.target.files];
        ev.target.value = "";
        this.uploadFiles(files);
    }

    // ------------------------------------------------------------------
    // History
    // ------------------------------------------------------------------

    async openHistory() {
        const revisions = await this.orm.searchRead(
            "wiki.page.revision",
            [["page_id", "=", this.state.pageId]],
            ["name", "create_date", "create_uid"],
            { order: "id desc", limit: 200 }
        );
        this.state.revisions = revisions;
        this.state.revision = null;
        this.state.revisionId = false;
        this.state.diff = [];
        this.state.mode = "history";
        if (revisions.length) {
            await this.selectRevision(revisions[0].id);
        }
    }

    async selectRevision(id) {
        const [[revision], diff] = await Promise.all([
            this.orm.read("wiki.page.revision", [id], ["name", "body_md", "create_date", "create_uid"]),
            this.orm.call("wiki.page.revision", "get_diff", [[id]]),
        ]);
        this.state.revisionId = id;
        this.state.revision = revision;
        this.state.diff = diff;
    }

    closeHistory() {
        this.state.mode = "read";
    }

    async restoreRevision() {
        const revision = this.state.revision;
        const confirmed = await this.confirm(
            _t("Restore the content of %s? The current content stays available in the history.", this.formatDate(revision.create_date)),
            { confirmLabel: _t("Restore") }
        );
        if (!confirmed) {
            return;
        }
        await this.orm.call("wiki.page.revision", "action_restore", [[revision.id]]);
        await this.loadPages();
        await this.loadPage(this.state.pageId);
    }

    // ------------------------------------------------------------------
    // Export and import
    // ------------------------------------------------------------------

    download(url) {
        const link = document.createElement("a");
        link.href = url;
        link.download = "";
        document.body.appendChild(link);
        link.click();
        link.remove();
    }

    exportMarkdown() {
        this.download(`/wiki_markdown/export/md/${this.state.pageId}`);
    }

    exportPageZip() {
        this.download(`/wiki_markdown/export/zip/${this.state.pageId}`);
    }

    exportAllZip() {
        this.download("/wiki_markdown/export/zip");
    }

    async pickImport() {
        if (await this.leaveEditor()) {
            this.importInputRef()?.click();
        }
    }

    async onImportPicked(ev) {
        const picked = [...ev.target.files];
        ev.target.value = "";
        if (!picked.length) {
            return;
        }
        const files = [];
        for (const file of picked) {
            files.push({ name: file.name, data: await fileToBase64(file) });
        }
        const result = await this.orm.call("wiki.page", "import_files", [files]);
        this.notification.add(
            _t("%(created)s pages created, %(updated)s pages updated, %(files)s files embedded.", result),
            { type: "success" }
        );
        await this.loadPages();
        if (result.page_id) {
            await this.loadPage(result.page_id);
            this.pushUrl();
        }
    }
}

registry.category("actions").add("wiki_markdown.wiki", Wiki);
