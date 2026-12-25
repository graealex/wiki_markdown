{
    "name": "Wiki",
    "summary": "Markdown wiki with page tree, live preview, images and history",
    "version": "20.0.1.0.0",
    "category": "Productivity",
    "author": "Milano Medien GmbH",
    "license": "LGPL-3",
    "depends": ["web"],
    "data": [
        "security/ir.access.csv",
        "views/wiki_page_views.xml",
        "views/wiki_menus.xml",
    ],
    "assets": {
        "web.assets_backend": [
            "wiki_markdown/static/lib/markdown-it/markdown-it.min.js",
            "wiki_markdown/static/src/wiki/**/*",
        ],
    },
    "application": True,
    "installable": True,
}
