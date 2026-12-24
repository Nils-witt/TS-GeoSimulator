# TS GeoSimulator (minimal scaffold)

This is a minimal TypeScript project scaffold.

Quick start

Install dependencies:

```bash
npm install
```

Build:

```bash
npm run build
```

Run (built):

```bash
npm start
```

Run (dev):

```bash
npm run dev
```

Architecture

The application is an Express server (`src/index.ts`) that runs the simulations in-process:

- `src/GeoSimulator.ts` owns the running connectors and vehicles and wires them together.
- `src/config/` stores the config in SQLite (`ConfigStore.ts`) and validates API input (`validation.ts`).
- `src/simulator/` contains the simulators. `RouteSimulator` drives one OSRM route; `RandomRouteSimulator` and
  `EmergencyDispatchSimulator` build on `MultiRouteSimulator`, which chains routes. `createSimulator.ts` maps a
  vehicle config to its simulator. A vehicle's configured speed is its maximum: `SpeedProfile.ts` makes it
  accelerate from standstill, follow the road speeds reported by OSRM, slow down for corners and brake in time for
  slower sections and the destination.
- `src/connectors/` exchanges data with external systems; `createConnector.ts` maps a connector config to its
  connector. `AbstractConnector.ts` holds only the lifecycle and status. The direction of the data is defined by two
  kinds of interfaces, and a connector can implement both: an `Ingestor` receives units (`UnitIngestor`) or alarms
  (`AlarmIngestor`) from an external system, an `Exporter` forwards vehicle updates to one (extend
  `AbstractExporter.ts`). `ApiConnector` is both; `AlarmConnector` is an ingestor; `WebSocketConnector`,
  `SqliteConnector` and `LiveStateConnector` are exporters. Vehicles are only attached to exporters.
  `LiveStateConnector.ts` is attached to every vehicle. It keeps the live state, stores the history in SQLite and
  publishes updates to the WebSocket (`src/server/websocket.ts`).
- `src/server/app.ts` and `src/server/routes/` define the HTTP API; the web UI is served from `public/`.
- `src/utils/` contains geo math (`Geo.ts`), the event emitter shared by entities and simulators, and logging.

Server settings (`.env`):

- `HOST` (default `127.0.0.1`; use `0.0.0.0` to expose it on the network. There is no authentication, and anyone
  who can open the page can read and change the config, including API tokens.)
- `PORT` (default `8080`)
- `DB_PATH` (default `./data/geosimulator.sqlite`)

Configuration

Connectors and vehicles are stored in the database and edited in the web UI under **Config**. Each change is
applied immediately: only the affected connector or vehicle is restarted. Disabled vehicles are stored but not run.

Alarms

An `AlarmConnector` receives the alarms of a [TMD-Units](https://github.com/Nils-witt/TMD-units) server (`url`: the
server root) over its notification stream (`/api/notifications/events`), with the updates and aborts of their missions.
As `token`, use an API token of a **Notification receiver** service account (Users page, **Only receive
notifications**). The web UI shows the last alarm on every vehicle whose ID equals the alarmed unit's ID; the
connector does not have to be selected on the vehicle. Last alarms are kept in the database. After a restart or a lost
connection, the alarms missed in the last 24 hours are fetched.

A vehicle with the `EmergencyDispatchSimulator` waits at its home station until it receives an alarm, drives to the
alarm's location, stays there for a random time and returns. An alarm received on the way home is responded to right
away, one received during a dispatch afterwards. If the location of the current alarm changes, the vehicle drives on to
the new one, also from the scene. If the alarm is aborted, it returns home or responds to the next alarm. Alarms raised more than 30 minutes ago are shown but not responded to. **Set next destination** dispatches
the vehicle without an alarm.

Web UI

Open http://127.0.0.1:8080/. It shows every vehicle's live position, status and current route on a map, plus a
per-vehicle history of status changes, routes and positions (kept in the database, so it survives restarts).

API

- `GET /api/vehicles`: live state of all running vehicles; `GET /api/vehicles/configs`: stored configs
- `GET /api/vehicles/types`, `GET /api/connectors/types`: required data fields per simulator/connector type
- `POST /api/vehicles`, `GET|PUT|DELETE /api/vehicles/:id`: create, read (live state and config), replace or
  delete a vehicle. Creating or replacing an enabled vehicle (re)starts it. A `PUT` whose body has a different
  `id` reassigns the vehicle to that unit: its config and stored history move to the new ID
- `GET|DELETE /api/vehicles/:id/history`: stored positions, status changes and routes
- `POST /api/vehicles/:id/control`: steer a running `EmergencyDispatchSimulator` or `RandomRouteSimulator`.
  Body `{"action": ...}` with `skipWait`, `extendWait` (plus `"seconds"`), `pauseWait`, `resumeWait` or
  `setNextDestination` (plus `"position": {"latitude", "longitude"}`, or `null` to clear it). The actions
  available right now are listed in the vehicle's `details.controls`; others are rejected with `409`
- `GET|POST /api/connectors`, `GET|PUT|DELETE /api/connectors/:id`: list, add, read, replace or delete a
  connector. Connectors are identified by a UUID `id` that the server assigns on `POST`; vehicles reference
  connectors by it, and the editable `name` is only a label. A connector that cannot be set up is rejected with
  `502`. Deleting also removes it from all vehicles
- `GET /api/connectors/status`: connection status per connector ID as `{"state", "message", "since"}`, where
  `state` is `connecting`, `connected`, `disconnected` or `error`. A stored connector that could not be set up at
  startup is listed as `error`. The web UI shows it on each connector card under **Config**
- `GET /api/connectors/:id/units`: units provided by a running ingestor such as `ApiConnector` (`id`, `name`, `position`,
  `updatedAt`), fetched fresh. A vehicle sends its positions to the unit whose ID equals the vehicle's ID; in the web
  UI, **Select…** next to a vehicle's Unit ID lists these units to choose from
- `ws://<host>/api/ws`: WebSocket with live updates as `{"type": ..., "data": ...}` messages, where `type` is
  `position`, `status`, `route`, `details`, `alarm` (a vehicle's new last alarm), `connector` (a connector's new status, with its `id`) or `reload`. Connections from other websites (foreign `Origin`) are rejected.
