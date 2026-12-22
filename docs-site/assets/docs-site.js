/*
 * feng3d 虚拟几何文档站（docsify）站点插件：深色主题切换、上一页/下一页分页、页脚。
 *
 * 仅由 docs-site/index.html 在 docsify 之前加载；不依赖外部库、不发网络请求。
 * 插件同时挂到 window.feng3dDocsSite 供 index.html 的 $docsify.plugins 引用，
 * 也供 scripts/check-docs-site.mjs 的 headless 校验确认配置存在。
 */
(function ()
{
    'use strict';

    var THEME_KEY = 'feng3d-docs-theme';

    function getThemeLink(title)
    {
        return document.querySelector('link[rel="stylesheet"][title="' + title + '"]');
    }

    function applyTheme(theme)
    {
        var dark = theme === 'dark';
        var vueLink = getThemeLink('vue');
        var darkLink = getThemeLink('dark');
        if (vueLink) vueLink.disabled = dark;
        if (darkLink) darkLink.disabled = !dark;
        document.body.classList.toggle('dark', dark);
        var btn = document.getElementById('docs-theme-toggle');
        if (btn)
        {
            btn.textContent = dark ? '切换到浅色主题' : '切换到深色主题';
            btn.setAttribute('aria-pressed', String(dark));
        }
        try
        {
            window.localStorage.setItem(THEME_KEY, dark ? 'dark' : 'light');
        }
        catch (e)
        {
            // 隐私模式下 localStorage 可能不可用；忽略即可，不影响阅读
        }
    }

    function currentTheme()
    {
        try
        {
            var stored = window.localStorage.getItem(THEME_KEY);
            if (stored === 'dark' || stored === 'light') return stored;
        }
        catch (e)
        {
            // ignore
        }
        return 'light';
    }

    function ensureThemeButton()
    {
        if (document.getElementById('docs-theme-toggle')) return;
        var sidebar = document.querySelector('.sidebar');
        if (!sidebar) return;
        var btn = document.createElement('button');
        btn.id = 'docs-theme-toggle';
        btn.className = 'docs-theme-toggle';
        btn.type = 'button';
        btn.title = '切换深色 / 浅色主题';
        btn.addEventListener('click', function ()
        {
            var darkLink = getThemeLink('dark');
            applyTheme(darkLink && !darkLink.disabled ? 'light' : 'dark');
        });
        var nav = sidebar.querySelector('.sidebar-nav');
        if (nav) sidebar.insertBefore(btn, nav);
        else sidebar.appendChild(btn);
        applyTheme(currentTheme());
    }

    function normalizeRoute(route)
    {
        var path = String(route || '/').split('?')[0].split('#')[0] || '/';
        if (path === '/' || path === '') return '/home';
        if (path.charAt(0) !== '/') path = '/' + path;
        path = path.replace(/\/+$/, '');
        if (/\/home$/.test(path)) return '/home';
        return path || '/home';
    }

    function sidebarRouteEntries()
    {
        var anchors = document.querySelectorAll('.sidebar-nav a');
        var entries = [];
        for (var i = 0; i < anchors.length; i++)
        {
            var a = anchors[i];
            var href = a.getAttribute('href') || '';
            if (!href || /^https?:\/\//i.test(href) || /^\/\//.test(href)) continue;
            if (href.charAt(0) !== '#') continue;
            var route = normalizeRoute(href.slice(1));
            entries.push({ title: (a.textContent || '').trim(), route: route, href: href });
        }
        return entries;
    }

    function ensurePageNav(route)
    {
        var main = document.querySelector('.markdown-section');
        if (!main) return;
        var old = main.querySelector('.docs-page-nav');
        if (old) old.parentNode.removeChild(old);
        var entries = sidebarRouteEntries();
        var current = normalizeRoute(route);
        var index = -1;
        for (var i = 0; i < entries.length; i++)
        {
            if (entries[i].route === current)
            {
                index = i;
                break;
            }
        }
        if (index < 0) return;
        var prev = index > 0 ? entries[index - 1] : null;
        var next = index < entries.length - 1 ? entries[index + 1] : null;
        if (!prev && !next) return;
        var nav = document.createElement('nav');
        nav.className = 'docs-page-nav';
        nav.setAttribute('aria-label', '上一页 / 下一页');
        if (prev)
        {
            var aPrev = document.createElement('a');
            aPrev.href = prev.href;
            aPrev.className = 'docs-page-nav-prev';
            aPrev.textContent = '← 上一页：' + prev.title;
            nav.appendChild(aPrev);
        }
        if (next)
        {
            var aNext = document.createElement('a');
            aNext.href = next.href;
            aNext.className = 'docs-page-nav-next';
            aNext.textContent = '下一页：' + next.title + ' →';
            nav.appendChild(aNext);
        }
        main.appendChild(nav);
    }

    function ensureFooter()
    {
        var main = document.querySelector('.markdown-section');
        if (!main) return;
        var old = main.querySelector('.docs-site-footer');
        if (old) old.parentNode.removeChild(old);
        var footer = document.createElement('div');
        footer.className = 'docs-site-footer';
        footer.innerHTML = 'feng3d 虚拟几何文档站（docsify 源，<strong>已接入 pages.yml</strong>：PR 仅构建校验，合并 master 后自动部署到 <a href="https://feng3d-labs.github.io/feng3d/docs-site/" target="_blank" rel="noopener">/feng3d/docs-site/</a>；合并前 404；旧站、/preview/、/dev/ 不替换；npm 不发布不推 tag）· '
            + '内容与仓库 <a href="https://github.com/feng3d-labs/feng3d/tree/master/docs" target="_blank" rel="noopener">docs/</a> 单一来源同步 · '
            + '构建/校验：<code>node scripts/build-docs-site.mjs</code> / <code>node scripts/check-docs-site.mjs</code> · '
            + '<a href="https://feng3d-labs.github.io/feng3d/preview/" target="_blank" rel="noopener">在线示例（GitHub Pages）</a>';
        main.appendChild(footer);
    }

    window.feng3dDocsSite = {
        themeToggle: function (hook)
        {
            var apply = function () { applyTheme(currentTheme()); };
            apply();
            hook.doneEach(function ()
            {
                ensureThemeButton();
                apply();
            });
        },
        pageNav: function (hook, vm)
        {
            hook.doneEach(function ()
            {
                var route = vm && vm.route ? vm.route.path : (location.hash || '#/').slice(1);
                ensurePageNav(route);
            });
        },
        footer: function (hook)
        {
            hook.doneEach(function ()
            {
                ensureFooter();
            });
        }
    };
})();
