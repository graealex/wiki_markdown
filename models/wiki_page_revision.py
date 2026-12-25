import difflib

from odoo import fields, models


class WikiPageRevision(models.Model):
    _name = "wiki.page.revision"
    _description = "Wiki Page Revision"
    _order = "id desc"
    _rec_name = "name"

    page_id = fields.Many2one(
        "wiki.page", "Page", required=True, index=True, ondelete="cascade"
    )
    name = fields.Char("Title", required=True)
    body_md = fields.Text("Content (Markdown)")

    def get_diff(self):
        """Line diff between this revision and the one saved before it.

        :return: list of ``[kind, text]`` with kind in ``hunk``, ``add``,
            ``del``, ``ctx``
        """
        self.ensure_one()
        previous = self.search(
            [("page_id", "=", self.page_id.id), ("id", "<", self.id)], limit=1
        )
        old = (previous.body_md or "").splitlines()
        new = (self.body_md or "").splitlines()
        lines = []
        if previous and previous.name != self.name:
            lines.append(["del", previous.name])
            lines.append(["add", self.name])
        for line in difflib.unified_diff(old, new, lineterm="", n=3):
            if line.startswith(("---", "+++")):
                continue
            if line.startswith("@@"):
                lines.append(["hunk", line])
            elif line.startswith("+"):
                lines.append(["add", line[1:]])
            elif line.startswith("-"):
                lines.append(["del", line[1:]])
            else:
                lines.append(["ctx", line[1:]])
        return lines

    def action_restore(self):
        """Make the content of this revision the current content of its page."""
        self.ensure_one()
        self.page_id.write({"body_md": self.body_md})
        return True
