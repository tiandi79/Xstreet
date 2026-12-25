#!/usr/bin/env python3
"""把 index.html + style.css + app.js + data.json 打成一个可双击打开的单文件 HTML。
用法: python3 pack.py [data.json] [输出.html]   （在 index.html 所在目录运行）"""
import json, sys, os, re
here = os.path.dirname(os.path.abspath(__file__))
data_path = sys.argv[1] if len(sys.argv) > 1 else os.path.join(here, 'data.json')
data = json.load(open(data_path, encoding='utf-8'))
handle = re.sub(r'[^A-Za-z0-9_]', '', str(data['me']['handle'])) or 'me'
out = sys.argv[2] if len(sys.argv) > 2 else os.path.join(here, f'x-street-{handle}.html')
html = open(os.path.join(here, 'index.html'), encoding='utf-8').read()
css = open(os.path.join(here, 'style.css'), encoding='utf-8').read()
js = open(os.path.join(here, 'app.js'), encoding='utf-8').read()
dj = json.dumps(data, ensure_ascii=False).replace('</', '<\\/')
assert '</script' not in js.lower()
html = re.sub(r'<link rel="stylesheet" href="style\.css(?:\?[^"]*)?" />', '<style>\n' + css + '\n</style>', html, count=1)
html = re.sub(r'<script type="module" src="app\.js(?:\?[^"]*)?"></script>',
    '<script id="xstreet-data" type="application/json">' + dj + '</script>\n<script type="module">\n' + js + '\n</script>',
    html, count=1)
assert 'src="app.js' not in html and 'href="style.css"' not in html
open(out, 'w', encoding='utf-8').write(html)
print(out, os.path.getsize(out))
