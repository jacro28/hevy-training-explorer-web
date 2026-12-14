# Putting a Tableau data app on Tableau Public

A handoff note on how I got my data app (the Hevy Training Explorer) onto Tableau Public, even
though Public doesn't support data apps yet. Use it as a recipe for your own app.

Live example: https://jacro28.github.io/hevy-training-explorer-web/
(source of the built site: https://github.com/jacro28/hevy-training-explorer-web)

## The short version

Tableau Public can't run a data app (a viz extension). It can show a **Web Page object**,
though. So:

1. Turn the data app into a **plain static website**: the same HTML, JS and CSS, plus the data in
   a file, plus a small script that *pretends to be Tableau*.
2. **Host** that website somewhere free and static (I used GitHub Pages).
3. Publish a **shell workbook** to Tableau Public: one dashboard that is just a Web Page object
   pointing at the hosted site.

To viewers it looks like a Tableau Public viz. Under the hood it's an iframe.

I got the idea by unpacking the *DataFam Advent Calendar* workbook on Tableau Public (rename a
`.twbx` to `.zip` to look inside). Its dashboard is a single Web Page zone pointing at the
author's own site. It also keeps the real data app on a sheet that isn't on the dashboard, so
the same workbook still works as a data app on Tableau Cloud or Server.

## How it fits together

```
Tableau Public dashboard
└── Web Page object  ──►  https://<you>.github.io/<repo>/      (static site)
                            ├── index.html
                            └── src/
                                ├── app-data.js     your data, as one JS file
                                ├── standalone.js   fake Tableau Extensions API
                                ├── app.js          your data app, UNCHANGED
                                └── styles.css
```

## Step 1: Make the static web copy

### The trick: a stand-in for the Extensions API

Inside Tableau, a data app loads `tableau.extensions.1.latest.min.js` and calls things like
`initializeAsync()`, `getAllDataSourcesAsync()`, `readMetadataAsync()` and `queryAsync()`.

For the web copy, swap that library for a small script that defines `window.tableau` itself and
answers the same calls from a data file. **Your app code doesn't change at all**, so the Tableau
version and the web version can't drift apart.

Mine, trimmed down (it serves one data source, and its `queryAsync` returns the requested
columns for every row):

```js
// standalone.js: loaded instead of tableau.extensions.1.latest.min.js
(function () {
  var data = window.__WEB_DATA__;          // set by app-data.js
  var rows = null;
  function allRows() {                      // the data is stored column by column, to keep it small
    if (rows) return rows;
    var names = Object.keys(data.columns);
    rows = [];
    for (var i = 0; i < data.count; i++) {
      var r = {};
      names.forEach(function (n) { r[n] = data.columns[n][i]; });
      rows.push(r);
    }
    return rows;
  }
  var source = {
    id: data.caption, name: data.caption,
    readMetadataAsync: function () { return Promise.resolve({ data: data.fields }); },
    queryAsync: function (q) {
      return Promise.resolve({ data: allRows().map(function (row) {
        var out = {};
        q.fields.forEach(function (f) { out[f.fieldCaption] = row[f.fieldCaption]; });
        return out;
      }) });
    }
  };
  window.tableau = { extensions: {
    initializeAsync: function () { return Promise.resolve(); },
    environment: { context: 'web', isExporting: false },
    workbook: { getAllDataSourcesAsync: function () { return Promise.resolve([source]); } }
  } };
})();
```

Only implement the calls your app actually makes. If your app uses filters, `worksheetContent`,
settings or `reportExtensionRenderComplete`, add stubs for those too. The Advent Calendar's
version also applies SET filters, for example.

### The data file

`app-data.js` is one line:
`window.__WEB_DATA__ = { caption, fields: [{fieldCaption, dataType}], columns: {...}, count }`.
A small build script (mine is Node, `scripts/build-web.mjs`) reads the CSV behind the workbook,
keeps **only the columns the app queries**, and writes the file. About 3,800 rows came to
roughly 770 KB.

### index.html

It's the extension's `index.html` with the Tableau library swapped out:

```html
<script src="src/app-data.js"></script>
<script src="src/standalone.js"></script>
<script src="src/app.js"></script>
```

I also added `<meta name="robots" content="noindex">` so people find it through Tableau Public
rather than through Google. That's optional.

**Test it locally** with any static server before hosting it. I compared every view of the web
copy with the Tableau version to check the numbers were identical.

## Step 2: Host it (GitHub Pages)

- Create a **separate, public** repo that holds only the built site. My app's source repo stays
  private. Pages on a free account needs a public repo, and that means **your data is public
  and downloadable as a raw file**. Decide that on purpose, and trim anything sensitive first.
  I replaced internal IDs with short codes and published only the columns the app needs.
- Add an empty `.nojekyll` file so GitHub serves the files as they are.
- Turn on Pages: Settings → Pages → deploy from branch `main`, folder `/`. Or use the CLI:
  `gh api -X POST repos/<you>/<repo>/pages -f "source[branch]=main" -f "source[path]=/"`
- My publish script rebuilds the site and **force-pushes it as a single commit**, so old
  snapshots of the data don't pile up in the repo's history.
- GitHub Pages doesn't send headers that block framing, so the site can be embedded in Tableau.
  Netlify, Vercel and Cloudflare Pages also work if you'd rather keep the data out of Git.

## Step 3: The Tableau Public shell workbook

Build it in Tableau Desktop (or Tableau Public Desktop):

1. **Connect to any small data source.** Tableau wants a workbook to have at least one, even
   though the dashboard won't use it. Mine is a two-row CSV.
2. Create a new dashboard and drag in a **Web Page** object with your hosted URL. Set its
   padding and border to 0 so it fills the dashboard.
3. **Sizing.** Mine:
   - **Default (desktop/tablet): Range, 768–1900 wide × 600–1300 tall.** 768 is where my app's
     tablet layout starts. My app caps its own content width and centres it on its own
     background, so a very wide frame still looks seamless.
   - **Phone device layout: fit width × 700 tall.** Keep the phone frame about one screen tall
     and let the app scroll *inside* it. A very tall frame pushes any fixed-position pop-ups
     (my workout detail panel) off-screen.
4. If the Web Page object is blank in Desktop, web objects are switched off. Turn them on under
   Help → Settings and Performance → Set Dashboard Web View Security.
5. Save to Tableau Public. Turn off "Show sheets as tabs" so viewers see only the dashboard.

From then on, **new data never needs a Tableau Public republish**. You update the hosted site,
and the dashboard shows the new version. Republish the shell only if you change its layout.

## Gotchas I hit

- **Hand-written `.twb` files can fail to open** even when they pass an XSD check. I got
  `attribute 'enable-sort-zone-taborder' is not declared` and the same for `auto-generated` on
  a device layout. Those attributes are only allowed when matching feature flags are declared
  in the workbook's `<document-format-change-manifest>`. The fix was to drop the attributes.
  Easiest of all: build the shell in Desktop by hand. It's two minutes of clicking.
- **Your data app's sandbox limits don't apply to the web copy, and vice versa.** In Tableau,
  extensions run in a null-origin sandbox. On the web they run on a normal origin. Keep the app
  free of external requests and both behave the same.
- **Two places to refresh.** If you also keep the real data app on Tableau Cloud, a data
  refresh now means republishing the Cloud workbook *and* rebuilding the site. I put both in
  one refresh routine.
- **If the hosted site goes down, the Public dashboard shows an empty frame.** Tableau Public
  isn't holding any of the content.

## Files in my project, for reference

The built site is in this public repo, so you can read the working
[`src/standalone.js`](src/standalone.js) and [`index.html`](index.html) here. The build scripts live
in my private source repo:

| File | What it does |
|---|---|
| `scripts/build-web.mjs` | Builds the static copy into `web/dist/` from the workbook's CSV |
| `web/standalone.js` | The stand-in for the Extensions API |
| `web/index.html` | The page shell |
| `scripts/publish-web.mjs` | Builds, then force-pushes `web/dist/` to the public Pages repo |
| `public-shell/` + `scripts/build-public-shell.py` | The Tableau Public shell workbook and its packager |
