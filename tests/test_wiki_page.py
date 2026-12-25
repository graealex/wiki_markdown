import base64
import io
import zipfile

from odoo.exceptions import UserError, ValidationError
from odoo.tests import TransactionCase, tagged
from odoo.tools import mute_logger

PNG = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
)


@tagged("post_install", "-at_install")
class TestWikiPage(TransactionCase):
    @classmethod
    def setUpClass(cls):
        super().setUpClass()
        cls.Page = cls.env["wiki.page"]
        cls.home = cls.Page.create(
            {"name": "UT Start", "body_md": "See [[UT Server Setup]] and [[ut server setup|the setup]]."}
        )
        cls.setup = cls.Page.create({"name": "UT Server Setup", "parent_id": cls.home.id})
        cls.sub = cls.Page.create({"name": "UT Docker: Notes/Tips?", "parent_id": cls.setup.id})

    def _attach(self, page, name="shot one.png"):
        return page.attach_file(name, base64.b64encode(PNG).decode())

    def test_revisions(self):
        """Creating a page and every change of title or text keeps a version; other writes do not."""

        def revisions():
            # newest first; the cached one2many is not kept in that order
            return self.env["wiki.page.revision"].search([("page_id", "=", self.home.id)])

        original = self.home.body_md
        self.assertEqual(len(revisions()), 1)
        self.home.body_md = "Second text"
        self.home.sequence = 5
        self.home.body_md = "Second text"
        self.assertEqual(revisions().mapped("body_md"), ["Second text", original])
        diff = revisions()[0].get_diff()
        self.assertIn(["add", "Second text"], diff)
        self.assertIn(["del", original], diff)
        revisions()[-1].action_restore()
        self.assertEqual(self.home.body_md, original)
        self.assertEqual(len(revisions()), 3)

    def test_rename_rewrites_links(self):
        self.assertEqual(self.setup.get_backlinks(), [{"id": self.home.id, "name": "UT Start"}])
        self.setup.name = "UT Server Installation"
        self.assertEqual(
            self.home.body_md, "See [[UT Server Installation]] and [[UT Server Installation|the setup]]."
        )
        self.assertEqual(self.setup.get_backlinks(), [{"id": self.home.id, "name": "UT Start"}])

    @mute_logger("odoo.sql_db")
    def test_title_rules(self):
        with self.assertRaises(ValidationError):
            self.Page.create({"name": "ut start"})
        with self.assertRaises(ValidationError):
            self.Page.create({"name": "A [b] c"})
        with self.assertRaises((ValidationError, UserError)):
            self.home.parent_id = self.sub
        self.assertEqual(self.Page.browse(self.Page.create_page(title="UT Start")).name, "UT Start 2")
        self.assertEqual(self.Page.browse(self.Page.create_page()).name, "New page")

    def test_delete_moves_subpages_up_and_keeps_shared_files(self):
        shared = self._attach(self.setup)
        own = self._attach(self.setup, "own.png")
        self.setup.body_md = "![a](%s) ![b](%s)" % (shared["url"], own["url"])
        self.sub.body_md = "![a](%s)" % shared["url"]
        self.setup.unlink()
        self.assertEqual(self.sub.parent_id, self.home)
        Attachment = self.env["ir.attachment"]
        self.assertEqual(Attachment.browse(shared["id"]).res_id, self.sub.id)
        self.assertFalse(Attachment.browse(own["id"]).exists())

    def test_attach_file(self):
        image = self._attach(self.home)
        self.assertTrue(image["is_image"])
        self.assertEqual(image["url"], "/web/image/%s" % image["id"])
        other = self.home.attach_file("list.csv", base64.b64encode(b"a;b\n1;2\n").decode())
        self.assertFalse(other["is_image"])
        self.assertEqual(other["url"], "/web/content/%s?download=true" % other["id"])

    def test_export_import_round_trip(self):
        image = self._attach(self.setup)
        self.setup.body_md = "Intro\n\n![shot|300](%s)" % image["url"]
        self.sub.body_md = "x ![a](%s)" % image["url"]
        data = self.home._export_zip()
        archive = zipfile.ZipFile(io.BytesIO(data))
        names = set(archive.namelist())
        self.assertEqual(
            names,
            {
                "UT Start.md",
                "UT Start/UT Server Setup.md",
                "UT Start/UT Server Setup/UT Docker Notes Tips.md",
                "_files/%s_shot_one.png" % image["id"],
            },
        )
        self.assertIn(
            "![shot|300](../_files/%s_shot_one.png)" % image["id"],
            archive.read("UT Start/UT Server Setup.md").decode(),
        )
        self.assertTrue(self.home._export_markdown().startswith("# UT Start\n\n"))

        (self.home | self.setup | self.sub).unlink()
        payload = [{"name": "wiki.zip", "data": base64.b64encode(data).decode()}]
        result = self.Page.import_files(payload)
        self.assertEqual((result["created"], result["updated"]), (3, 0))
        home = self.Page.search([("name", "=", "UT Start")])
        setup = self.Page.search([("name", "=", "UT Server Setup")])
        sub = self.Page.search([("name", "=", "UT Docker: Notes/Tips?")])
        self.assertEqual((setup.parent_id, sub.parent_id), (home, setup))
        self.assertRegex(setup.body_md, r"^Intro\n\n!\[shot\|300\]\(/web/image/\d+\)$")
        files = self.env["ir.attachment"].search([("res_model", "=", "wiki.page"), ("res_id", "=", setup.id)])
        self.assertEqual(files.raw.content, PNG)

        # importing the same archive again updates the pages and reuses their files
        result = self.Page.import_files(payload)
        self.assertEqual((result["created"], result["updated"]), (0, 3))
        self.assertEqual(
            self.env["ir.attachment"].search_count([("res_model", "=", "wiki.page"), ("res_id", "=", setup.id)]), 1
        )

    def test_import_loose_markdown(self):
        result = self.Page.import_files(
            [{"name": "UT Loose Note.md", "data": base64.b64encode(b"Just text\n\n- a\n").decode()}],
            parent_id=self.home.id,
        )
        page = self.Page.browse(result["page_id"])
        self.assertEqual((page.name, page.parent_id, page.body_md), ("UT Loose Note", self.home, "Just text\n\n- a"))
        with self.assertRaises(ValidationError):
            self.Page.import_files([{"name": "x.png", "data": base64.b64encode(PNG).decode()}])
