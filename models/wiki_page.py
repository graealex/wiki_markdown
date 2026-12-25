import base64
import hashlib
import io
import mimetypes
import posixpath
import re
import zipfile
from urllib.parse import unquote

from odoo import api, fields, models
from odoo.exceptions import ValidationError

# [[Title]] or [[Title|label]]
WIKI_LINK_RE = r"\[\[\s*%s\s*(\|[^\]\n]*)?\]\]"
# ![alt](/web/image/42) or ![alt](/web/content/42?download=true "title")
ATTACHMENT_URL_RE = re.compile(
    r"(!?\[[^\]\n]*\]\(\s*)(/web/(?:image|content)/(\d+)[^)\s]*)((?:\s+\"[^\"\n]*\")?\s*\))"
)
# ![alt](some/relative/path.png) or [name](files/doc.pdf)
RELATIVE_URL_RE = re.compile(
    r"(!?\[[^\]\n]*\]\(\s*)([^)\s]+)((?:\s+\"[^\"\n]*\")?\s*\))"
)
TITLE_LINE_RE = re.compile(r"\A\s*#\s+(.+?)\s*#*\s*(?:\n|\Z)")
UNSAFE_FILENAME_RE = re.compile(r'[\\/:*?"<>|\x00-\x1f]+')
ATTACHMENT_DIR = "_files"
MARKDOWN_EXTENSIONS = (".md", ".markdown", ".txt")


def _safe_filename(name):
    name = UNSAFE_FILENAME_RE.sub(" ", name or "").strip(" .")
    return re.sub(r"\s+", " ", name) or "untitled"


class WikiPage(models.Model):
    _name = "wiki.page"
    _description = "Wiki Page"
    _parent_name = "parent_id"
    _parent_store = True
    _order = "sequence, name, id"

    name = fields.Char("Title", required=True, index=True)
    body_md = fields.Text("Content (Markdown)")
    parent_id = fields.Many2one(
        "wiki.page", "Parent Page", index=True, ondelete="set null"
    )
    parent_path = fields.Char(index=True)
    child_ids = fields.One2many("wiki.page", "parent_id", "Subpages")
    sequence = fields.Integer(default=10)
    active = fields.Boolean(default=True)
    revision_ids = fields.One2many("wiki.page.revision", "page_id", "Revisions")
    revision_count = fields.Integer(compute="_compute_revision_count")

    @api.depends("revision_ids")
    def _compute_revision_count(self):
        for page in self:
            page.revision_count = len(page.revision_ids)

    # ------------------------------------------------------------------
    # Constraints
    # ------------------------------------------------------------------

    @api.constrains("parent_id")
    def _check_parent_id(self):
        if self._has_cycle():
            raise ValidationError(
                self.env._("A page cannot be placed below one of its own subpages.")
            )

    @api.constrains("name")
    def _check_name(self):
        for page in self:
            name = (page.name or "").strip()
            if not name:
                raise ValidationError(self.env._("A page needs a title."))
            if "[" in name or "]" in name or "|" in name:
                raise ValidationError(
                    self.env._(
                        "The characters [ ] and | cannot be used in a page title, "
                        "because they are part of the link syntax."
                    )
                )
            if page._find_by_title(name, exclude=page):
                raise ValidationError(
                    self.env._(
                        'A page with the title "%s" already exists. '
                        "Titles have to be unique, because links refer to them.",
                        name,
                    )
                )

    @api.model
    def _find_by_title(self, title, exclude=None):
        """Case-insensitive exact title lookup, including archived pages."""
        title = (title or "").strip()
        if not title:
            return self.browse()
        pattern = title.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
        domain = [("name", "=ilike", pattern)]
        if exclude:
            domain.append(("id", "not in", exclude.ids))
        return self.with_context(active_test=False).search(domain, limit=1)

    # ------------------------------------------------------------------
    # CRUD
    # ------------------------------------------------------------------

    @api.model_create_multi
    def create(self, vals_list):
        for vals in vals_list:
            if vals.get("name"):
                vals["name"] = vals["name"].strip()
        pages = super().create(vals_list)
        if not self.env.context.get("wiki_no_revision"):
            pages._create_revision()
        return pages

    def write(self, vals):
        if vals.get("name"):
            vals["name"] = vals["name"].strip()
        tracked = "name" in vals or "body_md" in vals
        before = {page.id: (page.name, page.body_md or "") for page in self} if tracked else {}
        res = super().write(vals)
        if tracked:
            changed = self.filtered(
                lambda page: before[page.id] != (page.name, page.body_md or "")
            )
            if not self.env.context.get("wiki_no_revision"):
                changed._create_revision()
            for page in changed:
                old_name = before[page.id][0]
                if old_name != page.name:
                    page._rename_links(old_name, page.name)
        return res

    def unlink(self):
        # subpages move up one level instead of becoming top-level pages
        for page in self:
            children = page.child_ids - self
            if children:
                parent = page.parent_id
                while parent and parent in self:
                    parent = parent.parent_id
                children.write({"parent_id": parent.id})
        self._rehome_attachments()
        return super().unlink()

    def _rehome_attachments(self):
        """Keep files that other pages still embed.

        Files are stored with the page they were uploaded to and are deleted
        with it. A file that is also embedded in another page is handed over
        to that page first.
        """
        attachments = (
            self.env["ir.attachment"]
            .sudo()
            .search([("res_model", "=", self._name), ("res_id", "in", self.ids)])
        )
        if not attachments:
            return
        others = (
            self.sudo()
            .with_context(active_test=False)
            .search([("id", "not in", self.ids), ("body_md", "like", "/web/")])
        )
        for attachment in attachments:
            pattern = re.compile(r"/web/(?:image|content)/%d(?!\d)" % attachment.id)
            for page in others:
                if pattern.search(page.body_md or ""):
                    attachment.res_id = page.id
                    break

    def copy_data(self, default=None):
        vals_list = super().copy_data(default=default)
        if "name" not in (default or {}):
            for page, vals in zip(self, vals_list):
                vals["name"] = self._unique_title(self.env._("%s (copy)", page.name))
        return vals_list

    def _create_revision(self):
        if not self:
            return
        self.env["wiki.page.revision"].sudo().create(
            [
                {"page_id": page.id, "name": page.name, "body_md": page.body_md}
                for page in self
            ]
        )

    def _rename_links(self, old_name, new_name):
        """Rewrite [[old_name]] links in all pages after a page was renamed."""
        pattern = re.compile(WIKI_LINK_RE % re.escape(old_name), re.IGNORECASE)
        pages = (
            self.sudo()
            .with_context(active_test=False)
            .search([("body_md", "like", "[[")])
        )
        for page in pages:
            body = pattern.sub(lambda m: "[[%s%s]]" % (new_name, m.group(1) or ""), page.body_md)
            if body != page.body_md:
                page.body_md = body

    @api.model
    def _unique_title(self, title):
        candidate, index = title, 1
        while self._find_by_title(candidate):
            index += 1
            candidate = "%s %s" % (title, index)
        return candidate

    # ------------------------------------------------------------------
    # Methods used by the wiki screen
    # ------------------------------------------------------------------

    @api.model
    def create_page(self, title=None, parent_id=False):
        """Create an empty page with a free title and return its id."""
        title = self._unique_title((title or "").strip() or self.env._("New page"))
        return self.create({"name": title, "parent_id": parent_id or False}).id

    def attach_file(self, name, data):
        """Store an uploaded file with the page and return how to embed it.

        :param name: file name
        :param data: base64 encoded content
        """
        self.ensure_one()
        self.check_access("write")
        attachment = self.env["ir.attachment"].create(
            {
                "name": name or "file",
                "raw": base64.b64decode(data or ""),
                "res_model": self._name,
                "res_id": self.id,
            }
        )
        is_image = (attachment.mimetype or "").startswith("image/")
        return {
            "id": attachment.id,
            "name": attachment.name,
            "is_image": is_image,
            "url": (
                "/web/image/%s" % attachment.id
                if is_image
                else "/web/content/%s?download=true" % attachment.id
            ),
        }

    def get_backlinks(self):
        """Pages that contain a [[link]] to this page."""
        self.ensure_one()
        pattern = re.compile(WIKI_LINK_RE % re.escape(self.name), re.IGNORECASE)
        pages = self.search([("body_md", "like", "[["), ("id", "!=", self.id)])
        return [
            {"id": page.id, "name": page.name}
            for page in pages
            if pattern.search(page.body_md or "")
        ]

    # ------------------------------------------------------------------
    # Export
    # ------------------------------------------------------------------

    def _export_markdown(self):
        """Markdown file content of one page: title as first heading, then the body."""
        self.ensure_one()
        return "# %s\n\n%s\n" % (self.name, (self.body_md or "").rstrip())

    def _export_zip(self):
        """Zip archive with one .md file per page and the embedded files.

        Subpages are stored in a folder named like their parent page. Images
        and other attachments are copied to the folder ``_files`` and the
        links are rewritten to relative paths, so the archive can be read by
        any Markdown tool and imported again.
        """
        pages = self.search([("id", "child_of", self.ids)]) if self else self.search([])
        Attachment = self.env["ir.attachment"]
        folders = {}
        used_paths = set()

        def folder_of(page):
            # folder that holds the subpages of `page`
            if page.id not in folders:
                parent = page.parent_id if page.parent_id in pages else None
                base = folder_of(parent) if parent else ""
                folders[page.id] = posixpath.join(base, _safe_filename(page.name))
            return folders[page.id]

        buffer = io.BytesIO()
        stored = {}
        with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as archive:
            for page in pages:
                directory = posixpath.dirname(folder_of(page))
                path = folder_of(page) + ".md"
                while path.lower() in used_paths:
                    path = path[:-3] + "_.md"
                used_paths.add(path.lower())
                depth = len([part for part in directory.split("/") if part])

                def replace(match, depth=depth):
                    attachment = Attachment.browse(int(match.group(3))).exists()
                    if not attachment:
                        return match.group(0)
                    try:
                        attachment.check_access("read")
                        raw = attachment.raw.content
                    except Exception:  # noqa: BLE001 - not readable: keep the link
                        return match.group(0)
                    if attachment.id not in stored:
                        filename = "%s_%s" % (
                            attachment.id,
                            _safe_filename(attachment.name).replace(" ", "_"),
                        )
                        stored[attachment.id] = posixpath.join(ATTACHMENT_DIR, filename)
                        archive.writestr(stored[attachment.id], raw or b"")
                    relative = "../" * depth + stored[attachment.id]
                    return match.group(1) + relative + match.group(4)

                body = ATTACHMENT_URL_RE.sub(replace, page.body_md or "")
                archive.writestr(path, "# %s\n\n%s\n" % (page.name, body.rstrip()))
        return buffer.getvalue()

    # ------------------------------------------------------------------
    # Import
    # ------------------------------------------------------------------

    @api.model
    def import_files(self, files, parent_id=False):
        """Import Markdown files and zip archives.

        :param files: list of ``{"name": filename, "data": base64 content}``
        :param parent_id: page below which pages without a parent are created
        :return: ``{"created": n, "updated": n, "files": n, "page_id": id}``
        """
        entries = {}
        for item in files:
            name = (item.get("name") or "").replace("\\", "/")
            data = base64.b64decode(item.get("data") or b"")
            if name.lower().endswith(".zip"):
                with zipfile.ZipFile(io.BytesIO(data)) as archive:
                    for info in archive.infolist():
                        if info.is_dir() or info.filename.startswith("__MACOSX/"):
                            continue
                        entries[posixpath.normpath(info.filename)] = archive.read(info)
            else:
                entries[posixpath.basename(name)] = data

        markdown_paths = sorted(
            (path for path in entries if path.lower().endswith(MARKDOWN_EXTENSIONS)),
            key=lambda path: (path.count("/"), path.lower()),
        )
        if not markdown_paths:
            raise ValidationError(
                self.env._("No Markdown file (.md) was found in the selected files.")
            )

        result = {"created": 0, "updated": 0, "files": 0, "page_id": False}
        page_by_folder = {}
        for path in markdown_paths:
            text = entries[path].decode("utf-8-sig", errors="replace").replace("\r\n", "\n")
            stem = posixpath.splitext(posixpath.basename(path))[0]
            match = TITLE_LINE_RE.match(text)
            if match:
                title = match.group(1).strip()
                text = text[match.end():].lstrip("\n")
            else:
                title = stem
            title = re.sub(r"[\[\]|]", " ", title).strip() or stem

            directory = posixpath.dirname(path)
            parent = page_by_folder.get(directory.lower()) if directory else None
            page = self._find_by_title(title)
            if page:
                result["updated"] += 1
                if not page.active:
                    page.active = True
                # follow the folder structure of the archive, unless that would
                # put the page below one of its own subpages
                if (
                    parent
                    and parent != page.parent_id
                    and str(page.id) not in (parent.parent_path or "").split("/")
                ):
                    page.parent_id = parent
            else:
                page = self.with_context(wiki_no_revision=True).create(
                    {
                        "name": title,
                        "parent_id": parent.id if parent else (parent_id or False),
                    }
                )
                result["created"] += 1
            page_by_folder[posixpath.join(directory, stem).lower()] = page
            result["page_id"] = result["page_id"] or page.id

            imported = {}

            def replace(match, page=page, directory=directory, imported=imported):
                url = match.group(2)
                if re.match(r"^([a-zA-Z][a-zA-Z0-9+.-]*:|/|#)", url):
                    return match.group(0)
                target = posixpath.normpath(posixpath.join(directory, unquote(url)))
                if target not in entries:
                    return match.group(0)
                is_image = match.group(1).startswith("!")
                if target in imported:
                    attachment_id = imported[target]
                    new_url = (
                        "/web/image/%s" % attachment_id
                        if is_image
                        else "/web/content/%s?download=true" % attachment_id
                    )
                    return match.group(1) + new_url + match.group(3)
                filename = posixpath.basename(target)
                # files written by the export are named <id>_<name>
                filename = re.sub(r"^\d+_", "", filename) or filename
                Attachment = self.env["ir.attachment"]
                # importing the same archive again reuses the files of the page
                attachment = Attachment.search(
                    [
                        ("res_model", "=", "wiki.page"),
                        ("res_id", "=", page.id),
                        ("checksum", "=", hashlib.sha1(entries[target]).hexdigest()),
                    ],
                    limit=1,
                )
                if not attachment:
                    mimetype = mimetypes.guess_type(filename)[0] or "application/octet-stream"
                    attachment = Attachment.create(
                        {
                            "name": filename,
                            "raw": entries[target],
                            "mimetype": mimetype,
                            "res_model": "wiki.page",
                            "res_id": page.id,
                        }
                    )
                result["files"] += 1
                imported[target] = attachment.id
                new_url = (
                    "/web/image/%s" % attachment.id
                    if is_image
                    else "/web/content/%s?download=true" % attachment.id
                )
                return match.group(1) + new_url + match.group(3)

            page.body_md = RELATIVE_URL_RE.sub(replace, text).rstrip("\n")
            if not page.revision_ids:
                page._create_revision()
        return result
