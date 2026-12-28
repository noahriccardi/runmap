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
* A road counts when your GPS passes within about 22 metres while heading along it, so
  crossing a street does not mark it.

## What is on the map

Roads and paths come from OpenStreetMap.

* **Streets** stay in, whatever their surface, including ones closed for roadwork or noted as
  closed to walking. Private streets and lanes inside cemeteries are left out.
* **Freeways** are left out. State highways count where they work as city streets (45 mph or
  less, or with a sidewalk).
* **Cemeteries:** no drives, lanes or paths. Main roads passing through stay.
* **Parks, playgrounds and playing fields:** no walking paths. Named bike trails and named park
  roads stay.
* **School, college, hospital, church, senior living, apartment, shop and business property:**
  no walking paths or service roads. Streets stay, as do named bike trails passing through.
* **Also left out:** alleys, driveways, parking lots, golf course paths, unpaved paths and
  mapped sidewalks (running on a sidewalk credits the street).
* A footpath needs a name, unless it is a bridge, an underpass or signed for bikes.
* **A path beside a road** (within about 30 metres and running the same way) is part of that
  road: one line, counted once, whichever of the two you run on. A walking path beside a bike
  path is folded into it the same way.
* **Divided streets:** with a narrow median (halves up to about 15 metres apart) a street is one
  road down the middle. Wider ones stay two. Summit Avenue always stays two.
* **Very small roundabouts** (a circle up to about 12 metres across on the map, so an island of
  about 5 metres) are ordinary crossings. You do not need to run round them.
* Grounds such as parks and cemeteries are only recognised where OpenStreetMap outlines them.
* In areas too large to draw, the total is rougher: it can include some paths these rules leave
  out, and counts both halves of a divided street.
* The background pictures still show left-out paths. Satellite photos are US government
  imagery: they cover the United States and look soft at the closest zoom.

## If a road is missing, or something should not be there

Press **Check a road** at the top of the map and click the spot. It lists what OpenStreetMap has
there and why each item is on or off your map. **Copy details** copies that list, to send to
whoever is fixing the site.

## Privacy

To draw the map, your browser asks OpenStreetMap services for map pictures, road data and
place outlines, and the US Geological Survey for satellite pictures, which reveals roughly
where you run. Your runs are not sent to them.
