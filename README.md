# RunMap

A website that shows which roads and paths you have run.

**Your site: https://noahriccardi.github.io/runmap/**

Your runs are saved in your own browser. They are never uploaded to GitHub.

## Turn the site on (one time)

In this repository on GitHub: **Settings**, **Pages**. Under *Build and deployment*, set
*Source* to **Deploy from a branch**, choose **main** and **/ (root)**, and press **Save**.
The site appears a minute or two later. Changes pushed to `main` go live the same way.
After an update, reload the page (it can take up to 10 minutes to show).

## Add your runs

Open **Your data** on the page.

* **Coming from the run-it-yourself RunMap:** choose `runmap.db` from its `data` folder. Your
  runs, areas and Strava link come across. Then stop using the old one: two copies would sign
  each other out of Strava.
* **Free:** import your history. On strava.com: Settings, My Account, *Download your account*,
  *Request download*. Strava emails a ZIP, which can take a few hours. Set Strava's language
  to English first. Importing again later adds only what is new.
* **Automatic:** link Strava. Strava requires a paid subscription to create an API app. At
  https://www.strava.com/settings/api set **Authorization Callback Domain** to
  `noahriccardi.github.io`, then paste the Client ID and Client Secret into the page.

With Strava linked, new runs sync when you open the page and every 30 minutes while it stays
open. A first sync of several hundred runs can take hours or days, because Strava limits
requests. It picks up where it left off.

## If Strava blocks sign-in

Some Strava addresses refuse requests from web pages. If the page says so, this free relay
gets round it:

1. Make a free account at https://dash.cloudflare.com and create a **Worker**.
2. Replace its code with the contents of [`relay/worker.js`](relay/worker.js) and deploy.
3. Paste the Worker's address (it ends in `workers.dev`) into *Sign-in relay address*.

The relay passes your sign-in to Strava and stores nothing.

## Areas

Press *Suggest from my runs* for your state, county, city and neighborhood, or search by
name. If a neighborhood has no outline, use *Draw an area*.

* Areas up to about 700 square kilometres show every road you have not run.
* Larger ones (big counties, states) show the percentage only. A whole state is measured
  county by county and can take a long time. To see untraveled roads in one part of it,
  zoom in and press *Load roads here*.

## Keeping your data safe

Your runs live in this one browser, on this one computer. *Download a backup* now and then.
Safari can delete a site's saved data after a week of browsing without a visit, so use Chrome
or Firefox, or keep backups. To move to another computer, restore a backup there. Backups do
not include your Strava keys.

## How distance is counted

* **Total distance run** is everything you ran, new or not.
* **Road and path covered** counts each stretch once. Run it twice and it counts once.
* **New road** for a run is what no earlier run had covered.
* Roads come from OpenStreetMap: streets, and paved trails, bikeways and footpaths. Freeways,
  private roads, alleys, driveways, parking lots, golf course paths, unpaved paths and mapped
  sidewalks are left out, so running on a sidewalk credits the street. Gravel *streets* stay.
* Service roads and footpaths count only when they look public. A service road needs a name. A
  footpath needs a name or a public walking or biking designation, unless it is in a park or is
  a bridge or underpass.
* Paths and service roads on school, college, hospital, senior living and apartment grounds are
  left out, where the map outlines those grounds. Their streets stay, as do named bike trails
  passing through.
* A street split by a narrow median (halves up to about 15 metres apart) is one road, drawn down
  the middle. Wider ones stay two roads. Summit Avenue always stays two.
* Where the map does not record a surface, footpaths and bikeways are treated as paved, and
  paths and tracks as unpaved unless they are signed for bikes.
* In areas too large to draw, the total can still include some golf, parking and campus paths,
  and counts both halves of a divided street.
* A road counts when your GPS passes within about 22 metres while heading along it, so
  crossing a street does not mark it.
* The background pictures still show left-out paths. Satellite photos are US government
  imagery: they cover the United States and look soft at the closest zoom.

## Privacy

To draw the map, your browser asks OpenStreetMap services for map pictures, road data and
place outlines, and the US Geological Survey for satellite pictures, which reveals roughly
where you run. Your runs are not sent to them.
