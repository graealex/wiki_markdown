from odoo import http
from odoo.http import request
from odoo.http.stream import content_disposition

from ..models.wiki_page import _safe_filename


class WikiExport(http.Controller):
    @http.route("/wiki_markdown/export/md/<int:page_id>", type="http", auth="user")
    def export_markdown(self, page_id, **kwargs):
        page = request.env["wiki.page"].browse(page_id).exists()
        if not page:
            return request.not_found()
        content = page._export_markdown().encode()
        return request.make_response(
            content,
            headers=[
                ("Content-Type", "text/markdown; charset=utf-8"),
                ("Content-Length", str(len(content))),
                ("Content-Disposition", content_disposition(_safe_filename(page.name) + ".md")),
            ],
        )

    @http.route(
        ["/wiki_markdown/export/zip", "/wiki_markdown/export/zip/<int:page_id>"],
        type="http",
        auth="user",
    )
    def export_zip(self, page_id=None, **kwargs):
        pages = request.env["wiki.page"]
        filename = "wiki.zip"
        if page_id:
            pages = pages.browse(page_id).exists()
            if not pages:
                return request.not_found()
            filename = _safe_filename(pages.name) + ".zip"
        content = pages._export_zip()
        return request.make_response(
            content,
            headers=[
                ("Content-Type", "application/zip"),
                ("Content-Length", str(len(content))),
                ("Content-Disposition", content_disposition(filename)),
            ],
        )
