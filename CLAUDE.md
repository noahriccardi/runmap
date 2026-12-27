# Notes for changing RunMap

Static site served by GitHub Pages from `main`, plain ES modules, no build step and no libraries.
Pushing to `main` publishes. The repository is public: never commit run data, keys or addresses.

* `engine.js` saved data, jobs, statistics. `geo.js` matching and median merging.
  `services.js` Strava, OpenStreetMap and the road rules. `parsers.js`, `sqlite.js` file import.
* Bump `RULES` in `services.js` after changing what counts as a road, or `MEDIAN_M` / `KEEP_SPLIT`.
  Users' roads are then downloaded again and runs rematched; runs must survive.
* Test before pushing: `node tests/engine.test.mjs` and `python3 -B tests/e2e.py`
  (both use the stand-in services in `tests/mock.py`; set `NO_PROXY=127.0.0.1,localhost`).
* The user is not a developer. Say what changed in plain words.
