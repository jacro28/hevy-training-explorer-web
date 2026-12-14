// Web copy only: stands in for the Tableau Extensions API so app.js runs as a plain web page.
// It answers the same calls app.js makes (initializeAsync, getAllDataSourcesAsync, readMetadataAsync,
// queryAsync) from window.__HEVY_WEB_DATA__, which scripts/build-web.mjs writes as src/app-data.js.
// app.js itself is copied unchanged from the Tableau package.
(function () {
  'use strict';
  var data = window.__HEVY_WEB_DATA__;
  if (!data) return; // app.js then reports "Extensions API not loaded"

  // The data file holds the table column by column ({ columns, count }) to keep it small.
  var rows = null;
  function allRows() {
    if (rows) return rows;
    var names = Object.keys(data.columns);
    rows = new Array(data.count);
    for (var i = 0; i < data.count; i++) {
      var row = {};
      for (var j = 0; j < names.length; j++) row[names[j]] = data.columns[names[j]][i];
      rows[i] = row;
    }
    return rows;
  }

  var source = {
    id: data.caption,
    name: data.caption,
    readMetadataAsync: function () { return Promise.resolve({ data: data.fields }); },
    queryAsync: function (query) {
      var fields = (query && query.fields) || [];
      return Promise.resolve({
        data: allRows().map(function (row) {
          var out = {};
          fields.forEach(function (f) { out[f.fieldCaption] = row[f.fieldCaption]; });
          return out;
        })
      });
    }
  };

  window.tableau = {
    extensions: {
      initializeAsync: function () { return Promise.resolve(); },
      // context 'web' marks the static web copy, as opposed to Tableau's sandbox.
      environment: { context: 'web', isExporting: false },
      workbook: { getAllDataSourcesAsync: function () { return Promise.resolve([source]); } }
    }
  };
})();
