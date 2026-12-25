# Wiki for Odoo 20 Community

Odoo Community has no wiki. The Knowledge app is Enterprise only, and the OCA
document pages are forms with required fields. This module adds a plain one:
a tree of pages on the left, the page on the right, written in Markdown.

## Writing

Click Edit and type. The preview next to the text follows along. Save with the
button or Ctrl+S.

Pictures go in by pasting a screenshot, dragging a file into the text, or the
Image button. To make one smaller, put a width after its name:

    ![network plan|300](/web/image/123)

On the page, a click on a picture opens it large, with zoom, rotate and download.

To link to another page, put its title in double brackets: `[[Backup]]`, or
`[[Backup|the backup plan]]` if the link should read differently. A link to a
page that does not exist yet is red, and clicking it creates the page.

Earlier versions of a page are in the three-dot menu under History.

## Getting content in and out

The three-dot menu exports a page as a `.md` file, or pages together with
their pictures as a `.zip`. Import takes `.md` files and those zips.

## Installing

Copy `wiki_markdown` into your addons folder, update the apps list and install
"Wiki". It needs nothing besides Odoo itself. Every internal user can read and
edit.

To run the tests:
`odoo-bin -d <database> -u wiki_markdown --test-tags /wiki_markdown --stop-after-init`

## Licence

LGPL-3, see `LICENSE`. Markdown is rendered with
[markdown-it](https://github.com/markdown-it/markdown-it) (MIT), which is
included.
