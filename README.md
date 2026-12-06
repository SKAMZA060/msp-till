# MySpazaPOS — browser till

The counter, as a static site. Deployed to **https://wms-till.myspazapos.co.za**.

No server of its own, no build step, no framework. Open `index.html` and it runs. Every call it
makes goes to the Hub's API, which remains the only place a sale is recorded.

## Why this is its own application

A counter is a product in its own right, not a screen in an admin console:

- a shop keeps trading while the Hub is being deployed, as long as the page is already open
- the till has no navigation, no dashboard and no session of its own to leak
- a bug in a warehouse report cannot take the counter down, and vice versa
- it can be cached and served as files, so a reload on a bad line still opens

The Hub keeps everything that matters: prices, stock, the ledger, the sale, and the record of which
tills are alive.

## Running it locally

Any static file server works. The one requirement is a **different port from the Hub**, so the
browser treats it as a different origin — which is exactly the situation in production.

```bash
# 1. Hub, telling it this origin is allowed
./mvnw spring-boot:run -Dspring-boot.run.arguments=\
"--app.till.allowed-origins=http://127.0.0.1:5174"

# 2. This app
python3 -m http.server 5174 --bind 127.0.0.1
```

Then set `apiBase` in [`assets/js/config.js`](assets/js/config.js) to `http://127.0.0.1:8095`,
sign in **on the Hub** (port 8095) once, and open `http://127.0.0.1:5174/`.

Cookies are scoped to a host, not a port, so the Hub's session travels to the till — which is the
same mechanism a real subdomain uses. Do not use `localhost` for one and `127.0.0.1` for the other:
they are different hosts and the session will not follow.

## What the Hub must provide

| Requirement | Why |
|---|---|
| `app.till.allowed-origins=https://wms-till.myspazapos.co.za` | CORS with credentials. Without it every call is anonymous. |
| `app.security.cookie-domain=.myspazapos.co.za` | So the session and `XSRF-TOKEN` cookies are readable on this host. |
| `POST /api/desktop/heartbeat` | The only reason an operator can see this till at all. |

The till checks in every 60 seconds with `channel: "WEB"`, so it appears in the Hub's
**Admin → Terminals** list labelled *Browser till*, alongside its last-seen time, how many sales it
is holding, and how long it was offline.

## What it does

- **Scan or search.** A barcode scanner is a keyboard: Enter in one field adds the item.
- **Basket** with per-line quantities and remove.
- **Cash** with tendered amount and change due; **card** and **EFT** when the line is up.
- **Discount**, owner only, which must carry a reason. Enforced again by the Hub.
- **Where the stock is** — the bins a product sits in, how much is sellable, how much is
  reserved or damaged, from the Hub's stock ledger.
- **Printable receipt**, showing the total the Hub recorded rather than the till's own arithmetic.

## Offline

A shop loses its line several times a day, and a customer holding bread cannot be told to come back.

- A sale that cannot reach the Hub is queued in IndexedDB **with the request id it was built with**,
  and replayed oldest-first, one at a time. The Hub treats that id as an idempotency key, so a
  replay is safe even when the first attempt actually succeeded and only the response was lost.
- **Card and EFT are withdrawn while offline.** Taking a payment that cannot be confirmed is worse
  than refusing it.
- A sale the Hub refuses on its merits — the stock went to someone else while the line was down —
  is flagged for the shopkeeper rather than retried forever.
- `sw.js` caches the shell so a reload with no network still opens. It intercepts only its own file
  list; every other request is left to the browser untouched.

## Checks

```bash
node scripts/check-actions.mjs   # every data-action has a function behind it
```

That guard exists because an action name is resolved at click time: a typo produces a button that
does nothing during a sale, and nothing at build time.

## Deploying

```bash
sudo mkdir -p /var/www/wms-till
sudo rsync -a --delete --exclude .git --exclude deploy ./ /var/www/wms-till/
sudo cp deploy/nginx/wms-till.conf /etc/nginx/sites-available/wms-till.conf
sudo ln -sf /etc/nginx/sites-available/wms-till.conf /etc/nginx/sites-enabled/
sudo certbot --nginx -d wms-till.myspazapos.co.za
sudo nginx -t && sudo systemctl reload nginx
```

Served over HTTPS only, because a till is a credential-bearing surface and WebSerial printing —
when it arrives — requires a secure context anyway.

## Not here yet

- account/credit sales, case and pack pricing, and a customer bar — these need the sale contract
  widened on the Hub (`customerId`, `dueAt`, `packId`), not more UI
- hardware receipt printing (needs HTTPS plus WebSerial)
- a till PIN. Until then the till runs as whoever is signed in to the Hub.
