# verusProxy
**Experimental** stratum proxy for VerusCoin based mining pools. This is currently work in progress.  
  
Proxy requires miner to support extra nonce subscription (xnsub) or will result in mostly low difficulty rejects.  
If the pool connection is lost, a new extra nonce will be assigned by the pool and sent to miners (xnsub)  
  
## Setup
    sudo apt install nodejs npm
    git clone https://github.com/hellcatz/verusProxy
    cd verusProxy
    npm install

## Your settings: config.local.json

`config.json` holds the defaults and is updated by `git pull`; **don't edit it**. Put your own settings in **`config.local.json`** next to it (git never touches that file). It only needs what you change; everything else comes from the defaults. For example:

```json
{
    "pools": [
        { "name": "luckpool NA", "host": "na.luckpool.net", "port": 3958, "ssl": true },
        { "name": "luckpool NA (tcp)", "host": "na.luckpool.net", "port": 3956, "ssl": false }
    ],
    "wallet": "RYourAddress",
    "dashboard": { "auth": "me:a-long-password" }
}
```

Objects like `dashboard` merge with the defaults key by key; lists like `pools` replace the default list. The setting names below are the same in either file.

**Moving from an edited config.json** (once, if `git pull` complains about config.json):

```
cp config.json ~/verusproxy-config-backup.json
git checkout -- config.json
git pull
node deploy/move-settings.js ~/verusproxy-config-backup.json
sudo systemctl restart verusproxy
```

`move-settings.js` writes only the settings that differ from the defaults into `config.local.json` and shows them.

## Modify config.js

### Proxy Setup

    "stratumPort": 8000,
    
**NOTE**: stratum port can not be the same as pool port  
    
#### Proxy TLS/SSL Encryption
If needed, generate self sign certificate to use with proxy stratum port

    openssl req -x509 -newkey rsa:4096 -keyout key.pem -out cert.pem -sha256 -days 3650 -nodes -subj '/CN=localhost'  

#### Enable TLS/SSL config

    "stratumSSL": {
        "enabled": true,
        "key" : "key.pem",
        "cert" : "cert.pem"
    },

### Pool Connection

    "pools": [
        { "name": "luckpool NA", "host": "na.luckpool.net", "port": 3958, "ssl": true },
        { "name": "verus.io",    "host": "pool.verus.io",   "port": 9998, "ssl": false }
    ]

Pools are tried in priority order; see *Pool failover* below. A single `"pool": {...}` entry still works.

#### Miner Authorization
By default, authorization from miner will be used to create pool connections for each unique miner address.  
  
Optionally, you may force all miners to use the specified proxy wallet.

    "wallet": "WALLET_ADDRESS",
    "password": "x"

## Run
    node proxy.js

---

# Fleet dashboard

The proxy now has a built-in web dashboard for all devices mining through it.

Open `http://<proxy-ip>:8080/` (port set by `dashboard.port`).

- **Hashrate chart** – fleet total, the total of whatever the filters select, and any number of individual devices (tick them in the table, or press *Plot filtered devices*). Ranges 1h / 6h / 24h / 7d / 30d. Toggle between **device-reported** (ccminer's own number) and **pool-side** (calculated from accepted shares × share difficulty — what the pool actually credits).
- **Device table** – drag column headers (or use the arrows under *Columns*) to reorder, sort by any column, search, filter by status / make / system / temperature, choose columns. Shows make, model, SoC, Android/OS version, kernel, cores, CPU MHz, CPU temp, battery temp/level, reported & pool-side hashrate, hashrate per core, shares, reject %, miner version, IP, uptime, last share. Values that belong together share a column (temperature with heat limit, USB charger with battery contacts, reported with pool-side hashrate, …): click either label in the header to sort by it. Under *Columns* each value can also be shown on its own.
- Offline devices stay in the table so you notice dead phones (auto-removed after 14 days, or press *Forget*).
- History is kept for 24h at 1-minute resolution and 30 days at 15-minute resolution, saved to `data/stats.json` so it survives restarts.
- **Device registry** – with ADB on, every phone's make, model, Android version, root, apps and ways in (ADB, Termux SSH, UserLAnd SSH) are read and kept up to date; click a device's name (or *Details*) for everything about it plus actions. See [Device registry (ADB)](#device-registry-adb).

## Device tags

Tag devices (a shelf, a room, how they are powered, a batch of phones…) to filter and chart them together. A device can have several tags (up to 20), so the totals of different tags can overlap. Tags are stored on the proxy in `data/tags.json`, so they survive restarts and are the same in every browser.

- **One device:** press **+** in its *Tags* column or details and tick tags, or type a new one. Click a tag to show only the devices that have it.
- **Many at once:** filter the table (e.g. make = Samsung), open **Manage → Tags** under the table and press *Add tag* or *Remove tag* for the devices shown.
- **Tags menu:** each tag's devices online and total hashrate; tick a tag to plot its total; *Show* filters the table to it; *Rename* (renaming onto an existing tag merges the two); *Delete* (the devices stay, just without the tag).
- **Chart:** *Plot tags* draws one line per tag. A line adds up the history of the devices that have the tag *now*, so tagging a device also moves its past into that line.
- The tag filter also has *No tags*, to find devices you haven't sorted yet.

Earlier versions had groups, one per device. The first start turns each group into a tag; `data/groups.json` stays as it was, for going back to an older version.

Devices are matched by worker name, so keep names unique and stable. Anyone who can open the dashboard can edit tags; set `dashboard.auth` if that should be restricted.

## Adding devices by hand

To see (and SSH into) devices that aren't mining through the proxy yet, open **Add phones → Add by address** and paste one per line, a name and its IP address, or just the address (then the address is its name):

```
phone21 192.168.1.61
phone22 192.168.1.62
192.168.1.70
```

Optionally give them a tag right away. Use the device's ccminer worker name as the name, so the row joins up with the mining data once it starts mining through the proxy. Only local network addresses are accepted (10.x, 172.16–31.x, 192.168.x, 100.64–127.x).

An added device shows as:
- **Not mining**: it answers on ADB or one of its SSH ports, but it isn't mining through the proxy;
- **Mining elsewhere**: ccminer's API answers and it's on another pool;
- **Online**: it mines through the proxy under that name;
- **Offline**: nothing answers.

Added devices are kept until you press **Remove** (they're never cleaned up automatically) and are stored with the rest of the stats in `data/stats.json`.

## Where the data comes from

| Source | Gives | Setup |
|---|---|---|
| Stratum traffic through the proxy | worker name, IP, miner software, accepted/rejected shares, **pool-side hashrate** | nothing — automatic |
| ccminer API, polled by the proxy (`:4068`) | **reported hashrate**, CPU temp, CPU MHz, cores, per-thread hashrate, ccminer share counts, ping | start ccminer with the API open to the LAN (below) |
| `agent/verus-agent.sh` on the device (optional) | **make, model, SoC, Android/OS version**, battery temp/level/charging, load, RAM — plus ccminer data if its API is localhost-only | run the script in Termux / on the board |

Devices are matched by **worker name** — the part after the dot in the miner login (`RYourAddress.phone01` → `phone01`). Use a unique worker name per device. Devices with no worker name are listed by IP.

### ccminer API (recommended, no install)

Add to each device's ccminer command line:

```
--api-bind 0.0.0.0:4068 --api-allow 0/0
```

or in its `config.json`: `"api-bind": "0.0.0.0:4068", "api-allow": "0/0"`.
(Use your LAN range instead of `0/0`, e.g. `192.168.1.0/24`, to keep it private.) The proxy polls every device it sees on stratum every 30 s. Devices behind NAT or mining elsewhere can be listed manually in `dashboard.ccminerHosts`, e.g. `["192.168.1.50", {"host": "192.168.1.51:4068", "name": "phone09"}]`.

### Device agent (optional, for make/model/system/battery)

Termux (Android):

```
pkg install curl
curl -O http://<proxy-ip>:8080/agent.sh      # or copy agent/verus-agent.sh over
chmod +x agent.sh
nohup ./agent.sh http://<proxy-ip>:8080 >/dev/null 2>&1 &
```

To start it with the phone, put that last line in `~/.termux/boot/start-agent` (Termux:Boot app), next to your ccminer start script.
Battery data works without root on most phones; if not, install the Termux:API app + `pkg install termux-api`.

Linux boards (Raspberry Pi, Orange Pi, …): same script, run it from `crontab -e` with `@reboot /path/verus-agent.sh http://<proxy-ip>:8080`.

Options (environment variables): `WORKER=phone01` (otherwise taken from ccminer's login), `TOKEN=...`, `CCMINER_API=127.0.0.1:4068`, `INTERVAL=30`. Test with `ONCE=1 ./agent.sh` — it prints the report instead of sending it.

### Dashboard settings (`dashboard` in config.local.json)

| key | default | |
|---|---|---|
| `enabled` | `true` | |
| `host`, `port` | `0.0.0.0`, `8080` | |
| `auth` | `""` | `"user:password"` to require a login for the dashboard: a login page, then you stay logged in for 30 days in that browser (*Log out* in the header). Works in in-app/built-in browsers too. Scripts can send it as HTTP Basic auth (`curl -u user:password`). Five wrong passwords lock that address out for a minute. Changing `auth` logs everyone out |
| `reportToken` | `""` | if set, agents must send the same `TOKEN` |
| `hashrateWindowSec` | `600` | averaging window for pool-side hashrate |
| `staleAfterSec` | `300` | connected but no accepted share for this long → "No shares" |
| `forgetOfflineAfterDays` | `14` | |
| `ccminerApi`, `ccminerApiPort`, `ccminerPollSec` | `true`, `4068`, `30` | |
| `ccminerHosts` | `[]` | extra ccminer APIs to poll |

## One device per phone

Devices are told apart by worker name **and** address:
- **Two phones with the same worker name** (e.g. a copied ccminer config) are shown as two devices: the one that had the name keeps it, the other appears as `name@address`, both marked *name also used by …*. That takes until both have handed in shares side by side: a phone that comes back from another address while its old connection is still open is not split. Give each phone its own worker name (the part after the dot in ccminer's user name).
- **The miner running twice on one phone** (two connections from the same address, e.g. a test session next to the normal miner, or Termux and UserLAnd both mining) stays one device, marked *miner ×2*: the two share the CPU, so stop the extra one. Device details list each connection with its own shares.
- **No device-reported hashrate** while a device is mining shows *no API*, with the reason on hover and in the device details: usually ccminer was started without `--api-bind 0.0.0.0:4068 --api-allow 0/0`, so its API only answers on the phone itself. The pool-side hashrate works regardless.

# Device registry (ADB)

The proxy can also keep a registry of your phones: what each one is, whether it's rooted, which ways in work, and buttons to act on it. It talks to the phones over **ADB on WiFi** (port 5555) using the proxy machine's own `adb` tool, and checks Termux SSH (8022) and UserLAnd SSH (2022) next to it.

**Turn it on**

1. On the proxy machine: `sudo apt install adb`, then once, as the user the proxy runs as: `adb start-server` (creates the proxy's ADB key in `~/.android/`).
2. `config.local.json`: `"adb": { "enabled": true }` (needs `dashboard.auth`, like remote commands), restart. The startup lines say `device registry over ADB: ON`.
3. Phones: keep ADB on WiFi after every reboot with a Termux:Boot script, e.g. `~/.termux/boot/adb-wifi` (rooted phones):
   ```
   #!/data/data/com.termux/files/usr/bin/sh
   su -c settings put global adb_enabled 1
   su -c setprop service.adb.tcp.port 5555
   su -c stop adbd
   su -c start adbd
   ```
4. The first time the proxy connects, each phone asks "Allow USB debugging?" for the proxy's key (tick *Always allow*). Instead of walking to every phone, rooted phones can get the key over Termux SSH: open the device's details and press **Install ADB key** (needs `ssh.enabled`; it appends the key to `/data/misc/adb/adb_keys` with `su` and restarts ADB on port 5555).

**CPU temperature.** ccminer can't report it on phones (it only reads `/sys/class/hwmon`, which phones don't have), and Android doesn't let Termux read the temperature sensors. With ADB on, the proxy reads it every minute over ADB from the CPU thermal zones (Exynos BIG/MID/LITTLE, Snapdragon cpu-*, MediaTek mtktscpu, …). On phones where the plain ADB shell can't read those, it asks Android's thermal service (Android 10+), or reads the zones through `su` if Shell has root, every `adb.tempEveryMin` (3) minutes. Hover the CPU °C cell to see where a value came from, or why there is none.

**Power and heat.** The same reading, every minute (`adb.liveEveryMin`), shows what keeps a phone from running at full speed. It reads a few dozen small kernel files with the phone's own shell. That starts no program on the phone and needs no root, and costs about 0.03 s of CPU time on a Galaxy S8.
- **Power warnings:** Samsung's power chip reports `SMPL_WARN` when the supply voltage sags, and the hardware then slows the CPU without Android's CPU MHz showing it. The kernel counts these, so the column is exact: warnings per second over the last hour, or since the phone's last start if that was less than an hour ago. S8s at full speed show 0 to 9 per second, S8s with a weak supply thousands; the dot turns orange from 10 and red from 100. Other models use 0.5 and 5, a first guess, because an S10 can't count more than 10 per second. Check the charger, the cable or the dummy battery, then restart the phone. On phones without the counter, the kernel log is searched every `adb.powerEveryMin` (10, 0 = off) minutes instead (needs root over ADB), and the column shows warnings per hour.
- **Charger:** the most current the phone takes from its charger. It decides this when it is plugged in or starts. An orange dot means it couldn't tell what kind of charger it is, which points to a bad cable or charger.
- **Battery contacts:** the current and voltage that come in through the battery contacts instead of the USB port, for phones without a battery that hang on a dummy battery or a board. Such a phone can have enough power although *Charger* shows only 500 mA. Sort by the column to group them. `0 mA` with a voltage means something is connected but gives no power, `none` that there is no voltage either, `battery` that the phone has a battery with its sensor, and a dash that the phone doesn't report it.
- **Heat limit:** how far the phone holds its cores below their top clock because the chip is hot. Hover for the limit and the average clock of each group of cores.
- **Battery:** the kernel's own level and temperature. Android's are made up while the setup profile spoofs the battery. `none` means the phone finds no battery sensor.

The *Power warnings* and *Slowed by heat* filters list the phones concerned, and the CPU temperature card counts them.

**What it shows.** Every minute the proxy checks each known device's ADB port and keeps the ADB connection open. The SSH ports are checked every `adb.sshEveryMin` (10) minutes while ADB is connected, else every minute. Once a day (`adb.inventoryEveryMin`), 5 minutes after a phone has restarted, after *Apply profile*, and when you press *Refresh info*, it reads over ADB: make, brand, model and marketing name, codename, Android version / SDK / security patch, build, SoC, cores, RAM, free storage, kernel, battery, uptime, WiFi address and MAC, serial number, Android ID, **root** (Magisk / KernelSU / APatch / su, its version, and whether the ADB shell may use it), Termux / Termux:Boot / Termux:API / UserLAnd versions, and the running ccminer command line. Phones that are still being set up (no Termux, or no root for Shell) are read every hour. This fills the table's make/model/system columns without the device agent; new columns *Root*, *Access* (ADB · Termux · UserLAnd), *Termux*, *UserLAnd*, *Free storage*, *Info read*, *Notes*, and a *Rooted or not* filter.

**One phone, one device.** A phone is recognised by its serial number, or by its Android ID when it has no usable serial number (the Android ID changes when a phone is wiped). When a phone comes back with a new address or another worker name, its device keeps its name, history, tags and settings, and takes over the address; *Logs in as* in the details shows the name its miner uses. Two devices that turn out to be one phone are merged by themselves: the name of the farm profile (`s8-361b02`) is kept if one has it, else the older name. When another phone has got a device's address, the device loses the address instead of becoming that phone. A device whose serial number was never read can't be recognised: use *Merge with…* in its details.

**Screen.** *Screen* (in the table and in the device details, for phones with ADB connected) opens the phone's screen in a window of its own, also in a phone's browser. Touch, hold and drag on it; *Back*, *Home*, *Recents*, *Wake* and *Sleep* are below it, and text typed there goes to the phone. It needs no root, installs nothing, and works over plain HTTP.
- **Live video** comes from [scrcpy](https://github.com/Genymobile/scrcpy)'s server, which encodes the screen with the phone's video chip. The proxy downloads that file once (to `data/scrcpy`, SHA-256 checked) and copies it to `/data/local/tmp` on a phone the first time its screen is opened. Opening the screen switches it on. Letters outside plain English (å, ä, ö) are pasted through the phone's clipboard.
- **Pictures** are used instead when the video doesn't start or the browser can't play it, and with the *Use pictures* button. The proxy takes a `screencap` about a second after the last one arrived. On a mining Galaxy S8 a picture takes about 3 seconds and 1.3 s of CPU time, and typed text can only be plain English.
- It runs only while a page watches: a page that is hidden, closed, or not touched for 3 minutes stops it. Who opened which screen is written to the proxy's log.

| `screen` setting | default | |
|---|---|---|
| `maxPhones` | `6` | phones that can be watched at the same time |
| `maxSize` | `1280` | longest side of the video in pixels |
| `fps` | `15` | most frames per second; a still screen sends none |
| `kbps` | `2000` | video bit rate |

**Device details.** Click a device's name (or *Details*): all facts, connection state with the reason when something doesn't work, notes (kept on the proxy), and actions: *Refresh info*, *Reconnect ADB*, *Reboot*, *Install ADB key*, *Run command*, *Remove*.

**Adding phones** (*Add phones*, top right): opens a window that scans the network and goes from there to a finished phone.
1. **Scan.** Tries port 5555 on every address of the proxy's own `/24` (or the ranges in `adb.scan`), silent addresses twice, since a phone with its screen off can take seconds to answer. About 25 s; it starts by itself when the last scan is over 10 minutes old.
2. **Check the list.** New phones come first, ready ones are ticked. Others say what they need: *Allow* on the phone, waking up, or that they are no phone. Known phones at a new address are listed with *Update address*; the ones already added are only counted. The suggested name is unique and the same as the pool worker name the farm profile gives the phone (`s8-361b02`: short model and the end of the serial number; the Android ID when there is no serial number), so mining data joins up. A name another phone has is refused.
3. **Pick a tag** for all of them, also a new one; the last one used is remembered. Tags with settings of their own in `farm.tags` are offered even when no phone has them yet: a phone only gets those settings with exactly that tag.
4. ***Add and set up*** adds the phones and shows the set-up plan for the tag (see *Set up a tag*); nothing changes on the phones until you confirm it. *Add only* just adds them.

**On USB** (same window, when one is plugged into the proxy machine): *Switch to WiFi & add* runs `adb tcpip 5555`, reads the phone's WiFi address, connects and adds it under the name you type. Unplug it afterwards. **Add by address** is described under *Adding devices by hand*.

**Phones are recognised by serial number and Android ID**, so a phone that gets a new address from DHCP is found by the next scan (*Update address*), and a phone listed twice under two names (renamed worker, added twice) is flagged as *same phone as …*.

**ADB in Remote commands.** The panel's second box picks the way in: *Termux SSH (8022)*, *UserLAnd SSH (2022)* (from `ssh.ports`), *ADB shell* or *ADB root shell*. ADB channels work without SSH (but still need the dashboard login). *ADB root shell* needs root granted to *Shell* (`com.android.shell`) in Magisk/KernelSU; the device details show whether it is.

| `adb` setting | default | |
|---|---|---|
| `enabled` | `false` | |
| `bin` | `"adb"` | path of the adb tool if it's not on `PATH` |
| `port` | `5555` | ADB port on the phones |
| `timeoutSec` | `20` | for single adb calls (commands use `ssh.timeoutSec`) |
| `liveEveryMin` | `1` | how often temperature, power warnings, charger, heat limit, battery and uptime are read; `0` = off, then only temperature and power warnings are read, the older way |
| `inventoryEveryMin` | `1440` | how often device info is re-read, if the phone doesn't restart |
| `sshEveryMin` | `10` | how often the SSH ports are checked while ADB is connected |
| `tempEveryMin` | `3` | phones where the reading above finds no CPU sensor: how often the temperature is read |
| `powerEveryMin` | `10` | phones without a low-voltage counter: how often the kernel log is searched; `0` = off |
| `parallel` | `6` | phones worked on at the same time |
| `scan` | `[]` | ranges for the scan in *Add phones*, e.g. `["192.168.1.0/24"]`; empty = the proxy's own networks |
| `scanTimeoutSec` | `3` | how long a scan waits for each address (0.5-15). A phone whose screen is off can need seconds for its first answer. An empty /24 takes about 25 s |
| `autoScanMin` | `60` | how often known phones that don't answer are looked for on the network, to take over their new address (10-1440); `0` = only when you scan |
| `scanRetries` | `1` | how often addresses that gave no answer are tried again (0-5); `0` = off. Addresses that refused the connection are not tried again |

Device facts are stored with the rest of the stats in `data/stats.json`. ADB gives full control of a phone, so like remote commands it only works with a dashboard login, and actions only from the dashboard page itself; the proxy only connects to devices it already knows or found in a scan of your LAN, never to an address typed into the page.

# Many phones (hundreds)

- **History** is kept in `data/history/` (one small line per minute appended to a file per day; 24 h of minutes and 30 days of 15-minute points), not in `stats.json`. At 400 phones: ~28 MB in memory and ~33 MB on disk, one ~8 KB append a minute, instead of a 52 MB `stats.json` rewritten every 5 minutes. The first start moves the old history out of `stats.json` (a copy is kept as `stats.json.before-history`).
- **ADB:** one `adb devices` per minute tells which phones are still connected; only the others get `adb connect`. The reading every minute takes about 0.15 s per phone, so 400 phones keep the 6 slots of `adb.parallel` busy for about 10 s of every minute. Device info takes longer, so at most 12 phones a minute are read again, also when all of them restart after a power cut. Raise `adb.parallel` (6) to 16-24 for hundreds of phones. `adb.servers` (1) spreads the phones over several adb servers on ports `adb.serverPort` (5037) and up; each phone always uses the same one.

# Phones on USB (slave computers)

For more phones than the WiFi can carry: the phones hang on USB boards, the boards on small Linux computers ("slaves"), and only the slaves are on the network. Off by default; `"usb": { "enabled": true }` in `config.local.json` switches it on.

- **The helper** (`slave/helper.js`) runs on every slave. It looks after the USB ports and the phones' ADB connections, and connects to this machine on port `usb.port` (8001), encrypted, with a key of its own per slave. The slave opens nothing on the network.
- **The hub** (`lib/usb_hub.js`) runs on this machine as a process of its own, started by the proxy. Every phone gets an address here that only this machine can reach, `127.77.x.y`. It belongs to the phone's serial number and stays the same on any port, board or slave, so the dashboard, the miner API and SSH work as with a phone on WiFi.
- **On the phone** these ports lead through the cable, nothing has to be installed for it:

| address on the phone | leads to |
|---|---|
| `127.0.0.1:8000` (`stratumPort`) | the stratum port of this proxy |
| `127.0.0.1:8080` (`dashboard.port`) | the dashboard |
| `127.0.0.1:3128` | a web proxy on the slave, for downloads. Only to the internet, ports 80 and 443, not to your LAN |
| `127.0.0.1:10022` | GitHub's SSH port |
| `127.0.0.1:8079` | one line about the cable: `box=up`, `box=down` (this proxy is away) or `box=lost` (the slave has no network itself), the time, the slave's name |

When a slave, its network cable or the hub fails, the miners notice at once and go to the next pool in their `verus.conf`; everything reconnects by itself within seconds. The helper also sets the clock of phones that started without the internet, and resets a USB port where a phone stays unreachable (at most every 10 minutes).

**Adding a slave.** It needs Debian 12, Ubuntu 24.04 or newer, on a PC or a Raspberry Pi. **USB slaves** at the top of the dashboard lists them; "Add slave" there shows one command to run on the new computer. "Remove" cuts a slave off within seconds, and its key is worthless from then on. The same without the dashboard, in the verusProxy folder on this machine:

```bash
node deploy/usb-slave.js add tiny-1      # also: list, remove tiny-1
```

The command holds the slave's key, so keep it to yourself; it is shown once. It installs Node, `adb` and the helper as the service `verus-slave` (`journalctl -u verus-slave -f` shows what it does). After an update of this proxy the slaves get the new helper by themselves; one that does not start is not used.

**The phones have to accept the slaves' ADB key** (`data/usb/adbkey.pub`, the same for all slaves, separate from this machine's own key). With `usb.enabled` it is one of the keys that the farm setup check wants on every phone, so Apply installs it. Do that while the phone is still on WiFi: without a screen nobody can answer the question on the phone. (Switching USB on makes all phones drift on this key at once. Automatic repairs then pause and ask you to look; "I have looked, go on" lets them install it everywhere.)

**Cable first, WiFi as backup** is the farm profile setting `cable`, off by default. Switched on for a phone, a tag or all phones, and after *Apply profile*, it works like this:
- The miner settings get two pools: `127.0.0.1` (the cable), then this proxy over WiFi. The miner goes to the second one a few seconds after the first fails; the boot script sends it back when the cable works again, within about a minute.
- After 10 minutes of mining over the cable the phone switches its WiFi off, and on again after 5 minutes without the cable. A slave that restarts does not bring its phones onto WiFi, a cable that keeps coming and going does. When only this proxy is away, WiFi stays off, because it would not help. `cableWifi: "on"` keeps WiFi on all the time, for the first tests.
- `apt`, `curl`, `git` and the SSH connection to GitHub go over the cable while it is there (a block of its own in `~/.curlrc`, `~/.gitconfig` and `~/.ssh/config`, and a file in `$PREFIX/etc/apt/apt.conf.d`), and the direct way otherwise.
- In Testing, and while a benchmark job runs, the miner's pool and WiFi stay as they are; only a lost cable still switches WiFi on.
- A phone with the setting on that hangs on no cable works over WiFi as before, so it can be on for all phones, plugged in or not. That is never drift; the phone's details show which way it goes now. What happened and when is in `~/.verusproxy/boot.log`. Phones without the setting keep their boot script and its stamp.

**On the dashboard** a phone on a slave is the same device as on WiFi. The column with its IP address shows the slave and the port instead. ADB, SSH, Apply and the Screen button go over the cable while it is plugged in, and over WiFi again when it is not. A new phone is added by itself about 20 seconds after it was plugged in, with the tag of its board if `usb.boards` gives it one; nothing on it is changed until you set it up. A phone that you remove from the list while it is plugged in waits under "Add phones". When a slave is lost, a red line says since when and how many phones were on it.

**Numbering the ports.** Linux names a socket by its way through the board's hub chips ("board 1-4, socket 2.3"), which follows the wiring and not the numbers on the board. "Number ports" under USB slaves solves that once: plug phones into port 1, 2, 3 ... one after the other, then save. From then on the dashboard says "port 15 of 20", on all boards with the same wiring. A board that is wired differently can have its own numbering.

| setting (`usb`) | default | |
|---|---|---|
| `enabled` | `false` | needs a restart of the proxy, like `port` |
| `port` | `8001` | where the slaves connect to; has to be reachable from them |
| `boards` | `{}` | a tag for the new phones on a board, e.g. `{ "tiny-1/1-4": { "tag": "Benchmark" } }`: slave and board as in the phone's details |

`data/usb/` holds `slaves.json` (the keys), `addresses.json` (which phone has which address), `ports.json` (the port numbers) and the ADB key. Include it in your backup and don't share it.

# Farm setup profile

**Lock screen**: no phone should have one, not even swipe, because Android turns the screen off again 10 seconds after a wake-up while it shows. The setup check reads `locksettings get-disabled`; Apply runs `locksettings set-disabled true`. A PIN, pattern or password has to be removed on the phone first: the step then fails and says so. Profile `lockScreenOff: false` leaves the lock screen alone (default: off on every phone).

**Wake lock**: without Termux's wake lock a phone sleeps as soon as its screen is off, and mines at a fraction of its speed. The setup check reads from Android whether the lock is held now (`dumpsys power`); Apply takes it when it is missing. A phone without it is *drifted* and never counts as ready in *Set up a tag*.

**Magisk autoboot** ([anasfanani/magisk-autoboot](https://github.com/anasfanani/magisk-autoboot/releases)): the phone switches itself on when power returns. The **-simple** build works on the Galaxy S8 and S8+ (SM-G950, SM-G955); every other model needs the standard build. Profile `magiskAutoboot`: `"auto"` (by model, default), `"simple"`, `"standard"` or `"none"`; `magiskAutobootVersion` (`v2.0.0`). The setup check reads `/data/adb/modules/*autoboot*` (version, which build, enabled). Apply / Set up phone install the right zip (downloaded once to `data/modules`, SHA-256 checked) with `magisk --install-module`; it becomes active at the next reboot, which the farm never does by itself.

**Termux packages** (Termux miners, always on): the setup check starts `git`, `ssh` and `curl` from Termux as root and flags any that no longer start. That happens after a partial `pkg install` upgrades one package past the libraries the phone has (for example `CANNOT LINK EXECUTABLE "git": library "libcrypto.so.4" not found`), which stops the benchmark runner from pulling and pushing. Apply fixes it with a full package upgrade (`apt-get full-upgrade`, keeping config files), run as the Termux user over ADB root (SSH when there is no ADB root). Mining keeps running. Set up phone and miner builds also upgrade all packages before installing any, so this does not happen again.

**Keys (phones run headless and cannot approve a key on the screen).** Every phone on the farm accepts the ADB and SSH keys in the box's list, kept in sync by the setup check and Apply:
- `farm.defaults.adbKeys` / `farm.defaults.sshKeys` in `config.local.json` (a list of lines, or one string with a key per line; tag and device entries add to them), and/or the files `data/keys/adb_keys.txt` and `data/keys/authorized_keys.txt` (one key per line, `#` comments).
- The box's own keys (`~/.android/adbkey.pub`, `~/.ssh/id_ed25519.pub`) are always included.
- On the phone: `/data/misc/adb/adb_keys` (only keys the box added are replaced; keys accepted on the phone stay) and a `# BEGIN/END verusproxy keys` block in Termux's `~/.ssh/authorized_keys`. adbd picks up new keys without a restart.
- A laptop's ADB key: Windows `%USERPROFILE%\.android\adbkey.pub`, macOS/Linux `~/.android/adbkey.pub` (made the first time `adb` runs there). Its SSH key: `~/.ssh/id_ed25519.pub` (`ssh-keygen -t ed25519` if there is none).
- After adding a key: *Apply profile* on the phones (or wait for the hourly check to mark them drifted and Apply).

One profile says how every phone should be set up; the proxy checks each phone against it every hour over ADB and shows the result in the **Setup** column (In sync / Drifted / Not set up) and under *Farm setup* in the device details. The check only reads (packages, `~/.termux/boot`, `dumpsys`, properties, Magisk's root list); it changes nothing on the phones. Needs `adb.enabled` and `dashboard.auth`; it runs as root when the ADB shell has root, otherwise some items show "?".

Settings: `farm.defaults`, then `farm.tags["<dashboard tag>"]`, then `farm.devices["<device name>"]`, later ones win key by key. If a device has several tags with settings, they apply in the order they have in the config file; the device details show which ones were used. (`farm.groups`, the name from before tags, still works.) Each merged profile has a short stamp (printed at startup and shown per device); the managed boot script carries it as `# verusproxy-profile: <stamp>`. The stamp covers what is in that script: the settings it uses, the proxy's address and the miner's path. Other settings (LED colours, find me, keys, …) have checks of their own, so changing one does not make every boot script count as old; the phones are still checked again within a minute.

```json
"farm": {
    "tags": { "slow S8s": { "cpuset": "0-3" } },
    "devices": { "s20tx": { "batterySpoof": false, "minerBuild": "a1b2c3d" } }
}
```

| key | checked as |
|---|---|
| `termuxVersion` | Termux version equals this (empty = any version) |
| `termuxApk`, `bootApk` | where setup installs Termux / Termux:Boot from (not checked) |
| `bootScript` | `~/.termux/boot/<name>` exists and carries the profile stamp; missing = "Not set up" |
| `batteryOptimisationOff` | `com.termux` is on the `deviceidle` whitelist |
| `magiskAutoGrant` | Magisk allows root forever to Termux and to Shell (ADB) |
| `cpuset` | `/dev/cpuset/foreground/cpus` equals this |
| `batterySpoof` | `dumpsys battery` is spoofed (updates stopped) or real |
| `adbWifiPort` | `service.adb.tcp.port` equals this |
| `minerBuild` | commit, checksum prefix or code path of the miner (from *Miner updates*); empty = not checked |
| `minerEnv` | where ccminer runs: `termux`, `userland` or `none` (the boot script only starts a Termux miner) |
| `minerArgs` | ccminer arguments the boot script starts it with; the file after `-c` is checked, see below |
| `minerThreads` | threads in the miner settings; `0` = one per core |
| `wallet` | wallet in the miner settings; empty = a phone keeps the one it has, and a fresh phone gets the one most phones use |
| `testing` | `true`: in Testing for good, see below |
| `autoFix` | `false`: automatic repairs leave the phone alone, see below (default `true`) |
| `cable` | `true`: over a USB slave computer when the phone hangs on one, WiFi as backup, see *Phones on USB*. Changes the miner settings and the boot script (Termux miners only) |
| `cableWifi` | with `cable`: `"auto"` switches WiFi off while the cable works, `"on"` leaves it on |
| `agent` | boot script starts `~/verus-agent.sh` when it is there (not checked) |
| `retireBootScripts` | old boot scripts the managed one replaces; reported while they are in `~/.termux/boot`, moved to `~/.verusproxy/retired-boot`, never deleted |
| (always) | ccminer runs exactly once |

`farm.proxyUrl` (default: this machine's LAN address and dashboard port) is what the boot script gives the agent, and its host is the pool in the miner settings. Set it when this machine has more than one network address, so that it can't change by itself.

**Miner settings** (`~/ccminer/verus.conf`): the check compares what the file means with what Apply would write. The first pool has to be this proxy, the wallet the one from the settings, the worker name the phone's own, and the threads as in the profile. Order, pool names and extra settings do not matter, and a phone may keep any worker name that no other phone has. Apply corrects the file, keeps the old one beside it (`verus.conf.before-<date>`), and restarts the miner, because ccminer reads the file only when it starts.

**The managed boot script** `~/.termux/boot/verusproxy-setup` is generated from the profile: one instance only (`~/.verusproxy/boot.lock`), wake lock (also when Apply starts it without a reboot), Termux services and sshd, then as root: ADB on, ADB over WiFi on `adbWifiPort` (restarts adbd), battery spoof, cpuset. With `minerEnv: "termux"` it keeps ccminer running in screen `ccminer` (never a second one, also not next to a UserLAnd miner), restarting it after 10 s / 30 s / 120 s when it keeps dying; it re-applies the cpuset when Android resets it and starts the agent. Every 3 minutes it wakes and unlocks the screen and brings Termux to the front when it is not; when Android counts the phone as asleep or locked although its screen is on, it turns the screen off and on, at most once an hour. With `minerEnv: "userland"` it runs `~/kluster/update-UserLAnd.sh` once at boot, as `start-kluster.sh` did. Log: `~/.verusproxy/boot.log`. It replaces `start-kluster.sh` (ADB, battery spoof, UserLAnd start) and `start-sshd`; other boot scripts (e.g. `verus-runner.sh`) and the kluster cron jobs are left alone.

**Apply profile** (device details, or `POST /api/farm/apply {"worker": "...", "dryRun": true|false}`) re-checks the phone and fixes only the drifted items: the boot script and file moves over SSH as the Termux user, root items over the ADB root shell (or Termux's `su` over SSH when ADB has no root), the ADB port last. Installing apps, a wrong miner environment, a miner running twice and miner builds are listed for you instead. `dryRun` (the default) only lists the commands; the dashboard shows them and asks before running. The boot script is not written while the miner runs somewhere else than `minerEnv` says. Command line, runs nothing: `node deploy/farm-check.js --plan [--set minerEnv=userland] <device>`.

**Set up a tag** (*Farm setup* line above the table): sets up all phones with one tag, also ones that are *Not set up*. It checks them first and lists what it would do; after you confirm, it applies the profile to several phones at a time and repeats it per phone until the phone is in sync, only things for you are left, the same step fails twice with nothing else moving, or 6 rounds are over (a new phone needs about three: Termux unpacks itself, openssh is installed, then the rest runs over SSH). One phone failing does not stop the others. *Stop* lets each phone finish the step it is at. The proxy does the work, so the page can be closed; restarting the proxy ends the batch. It does not install Termux: that has to be on the phone. SSH must accept the proxy's key (or `ssh.password`) as soon as openssh is installed.

| `farm` setting | default | |
|---|---|---|
| `setupParallel` | `4` | phones set up at the same time |
| `setupPhoneMin` | `45` | minutes before a phone is given up on and its place goes to the next one |

API: `POST /api/farm/batch/plan {"tag": "..."}`, `GET /api/farm/batch`, `POST /api/farm/batch/start {"id": "..."}`, `POST /api/farm/batch/stop {"id": "..."}`.

**Testing** (*Testing…* in the *Farm setup* line, in a phone's details, or in the Tags menu) leaves phones alone while you benchmark or try things on them:
- *Some phones, until a time:* tick them, give a reason and how long (up to 30 days). It ends by itself.
- *Every phone with a tag,* also ones that get the tag later, until you switch it off. `"testing": true` in the farm settings of a tag or device does the same.
- *A benchmark job* (`~/.verusproxy/miner.paused` and its script running) counts as Testing by itself until the job is done.

These phones are still checked, and shown as *Testing · 3 differences* instead of *Drifted*. *Apply*, *Set up a tag* and *Miner updates* leave them out, and so do commands to several phones; a command or a miner for one phone picked by itself still works (the page asks). On the phone the watchdog leaves the miner, the cpuset, the screen and the app in front alone, so after a reboot the miner stays off until Testing ends. ADB, sshd, the wake lock and the battery spoof are kept, and a benchmark job still gets the CPU to itself. The proxy tells the phone with the file `~/.verusproxy/hold` (`UNTIL=<seconds since 1970>`, `0` = until it is removed), over SSH or ADB root, and tries again while the phone does not answer; an end time also works while the proxy is away. This needs boot script version 12: a phone with an older one says so in its details. When Testing ends, the phone is checked at once and shows as drifted if it differs from its profile.

**Automatic repairs** (*Repairs…* in the *Farm setup* line) are off until you switch them on:
- *Off:* drifted phones are only shown.
- *Only write down:* what would be repaired goes into each phone's history. Nothing changes on the phones. Meant for the first week.
- *Repair:* the proxy runs Apply's steps for the drifted items by itself, a few phones at a time.

It repairs: files owned by the wrong user, ADB and SSH keys, sshd, the boot script, the crontab, battery optimisation and spoof, the lock screen, the app in front, the wake lock, the status LED, the cpuset, root grants, the benchmark runner, Termux packages, a missing or stopped miner, and `verus.conf`. It never restarts a phone, installs or reinstalls Termux, or changes the build of a running miner. It asks first for *magisk-autoboot* (changes how the phone starts) and the ADB port. Those, items it gave up on, runners waiting for their deploy key and everything Apply lists for you are under *Needs you*, with a button where one step does it.

What holds it back:
- An item has to be wrong for 5 minutes, and the phone up for 10: the phone's own watchdog comes first.
- 4 phones at a time (`farm.fixParallel`), of which 2 with package upgrades or a new miner.
- An item that fails or comes back 3 times within 24 hours is left to you, until you press *Try again* or it was right for a day.
- When more than 1 in 5 phones (and more than 3) drift on the same item, or miners stop on two phones after a repair, everything pauses until you press *I have looked, go on*. A change of the farm settings or a new boot script version makes every phone drift, so it also asks then.
- Left out: phones in Testing or with a benchmark job, phones with `"autoFix": false`, phones someone is setting up, and new phones. A phone counts as known when it was on the dashboard as the repairs were switched on, or after a person used Apply or *Set up a tag* on it: anything on the network can show up as a miner, and that must not be enough to get keys and settings.

API: `GET /api/farm/repairs`, `POST /api/farm/repairs/mode {"mode": "off"|"watch"|"on"}`, `POST /api/farm/repairs/resume {}`, `POST /api/farm/repairs/request {"workers": [...], "key": "cpuset"}` (one step, now, also while repairs are off). State: `data/repairs.json`.

**History:** `data/farm-log.jsonl` (10 MB, then `.1`) keeps what drifted when, when it was right again, what Apply and the automatic repairs did and when a phone was in Testing. A phone's details show it, with how long each item has been wrong.

API: `POST /api/farm/testing/start {"workers": [...], "minutes": 60, "reason": "..."}`, `POST /api/farm/testing/end {"workers": [...]}`, `POST /api/farm/testing/tag {"tag": "...", "on": true|false, "reason": "..."}`, `GET /api/farm/history?worker=...`.

Tests (no phones, no network): `npm test`.

Dry run without the proxy (read-only, saves nothing): `node deploy/farm-check.js s8tx 192.168.1.21` (`--json` for the raw result). Check one device now from the dashboard: *Check setup* in its details, or `POST /api/farm/check {"workers": [...]}`.

# Miner updates

The **Miner versions** card (below Remote commands) shows which ccminer every phone has and puts a new one on many phones at once. It works over SSH (Termux, port 8022; or another port from `ssh.ports`, e.g. UserLAnd 2022), so it needs the same setup as Remote commands: `ssh.enabled` and `dashboard.auth`.

**What it shows.** For each device: the miner program it runs (or has installed), how it was started (screen session or background), the command line, its checksum, the build (branch + commit) when it was built by the proxy, and whether the previous version is kept. Devices are checked once a day (`miner.checkEveryMin`), when a miner or phone has restarted, and after every job; *Check devices* does it now. The newest commit of the source branch (default `zzpajk/CCminer-ARM-optimized` @ `variants`) is looked up on GitHub, so the table's **Miner build** column and the card show who is on the newest build (green) and who isn't (amber · update).

**Library behind the phones.** A build made on the phones does not go into the proxy's library by itself, and new phones get their miner from there. When most phones of a model run a newer build than the library has, the card says so (and *miner library is behind the phones* shows in the *Farm setup* line): choose one of those phones and press *Copy from device*. Apply's plan names the build it will install, and says when phones of that model run a newer one.

**Three ways to get a miner onto phones:**
1. **Build newest on each phone** – each phone installs what's missing of git, curl, screen and bash (`pkg install` in Termux, `apt-get` in UserLAnd), fetches the newest commit of the branch into `~/.verusproxy/ccminer-src` and runs the fork's own `build-verus.sh` (it installs clang and the build tools the first time; a few minutes per phone, all phones at once). Builds run in the background on the phone; the card shows each phone's progress, and keeps following them if the proxy restarts. *Pause mining while building* makes builds much faster; mining is started again afterwards, also when the build fails.
2. **Install a miner file kept on the proxy** – *Copy from device* takes the miner a phone already has (e.g. one you just built there: build on one phone, copy, install on the rest). *Download* takes a link to a program, `.tar.gz` or `.zip` (the file with `ccminer` in its name is used). Only ARM programs are accepted.
3. **Roll back** – puts back the previous miner kept by the last install.

**How an install works on each phone** (the same for all three):
- the new program is checked to really run there (`-V`): missing libraries or the wrong CPU type are caught before anything is replaced;
- the old program is kept next to it as `<name>.old`;
- the new one replaces the program the running miner uses (if none runs: `miner.path`, default `~/ccminer/ccminer-verus`);
- with *Restart miner* on, the running miner is stopped and started again **the same way**: same command line and folder, in the same screen session if it ran in one (e.g. the fork's `start-ccminer.sh`), otherwise in the background (output in `~/.verusproxy/miner.log`);
- if the new miner doesn't stay up for 12 s, the old one is put back automatically (shown as *Rolled back*, with the miner's last output).

Device details (click a name) show the same per device, with *Check*, *Build newest* and *Roll back*. Everything the proxy keeps on a phone is in `~/.verusproxy/`; miner files on the proxy are in `data/miners/`.

| `miner` setting | default | |
|---|---|---|
| `repo`, `branch` | `https://github.com/zzpajk/CCminer-ARM-optimized.git`, `variants` | source for *Build newest* (needs `build-verus.sh` in the branch) |
| `path` | `~/ccminer/ccminer-verus` | where the miner goes on a phone that isn't running one |
| `match` | `ccminer` | the running miner is the process with this in its program name |
| `sshPort` | `0` (= `ssh.port`) | default port for miner jobs; the card can pick another one from `ssh.ports` |
| `buildTimeoutMin` | `120` | stop following a build after this |
| `checkEveryMin` | `1440` | how often devices are checked, if the miner doesn't restart |
| `archs` | `["aarch64", "arm"]` | program types accepted for download/copy |

# Pool failover

List several pools in priority order; the proxy mines on one and moves every device to the next if it stops answering. Devices stay connected to the proxy the whole time — they just get a new extranonce and job (this is why miners must support extranonce subscription, which ccminer does).

```
"pools": [
    { "name": "luckpool NA", "host": "na.luckpool.net", "port": 3958, "ssl": true },
    { "name": "verus.io",    "host": "pool.verus.io",   "port": 9998, "ssl": false }
],
"failover": {
    "enabled": true,
    "connectFailures": 2,
    "connectTimeoutSec": 15,
    "submitTimeoutSec": 60,
    "probeEverySec": 60,
    "failback": true,
    "failbackAfterSec": 300
}
```

(The old single `"pool": {...}` entry still works and means a list of one.)

**When does it switch?** Only when the pool stops talking to the proxy:

- `connectFailures` connection attempts in a row fail (refused, TLS error, or no answer to subscribe within `connectTimeoutSec`), or
- shares were submitted and *nothing* came back for `submitTimeoutSec`.

TCP keepalive is enabled on pool connections so dead links are noticed even when nothing is being submitted.
Time since the last block or job is **never** a reason to switch — Verus blocks have no upper time limit. Rejected shares don't trigger a switch either (the pool is up; that's a config or miner problem) — they show in the dashboard.

**Failback.** The proxy probes the standby pools every `probeEverySec` (connect, subscribe and log in with a `.proxyprobe` worker, then hang up). When the preferred pool has passed probes continuously for `failbackAfterSec`, it moves back.

**Dashboard control.** The Pools panel shows each pool's status, ping, pool-side hashrate, accepted/rejected shares, time since last job, last problem, and a log of switches. With a login configured you can:

- **Switch here** — moves all devices to that pool and makes it the *preferred* pool (failover still protects you; failback returns to it instead of #1).
- **Auto failover** on/off.
- **Use priority order** — clears the preferred pool so #1 is preferred again.

Pool control only works when `dashboard.auth` is set (it moves all your hashrate, so it must not be open to the whole LAN), and it can only switch between pools listed in your settings — never to an address typed into the page. Requests also need a custom header and must come from the dashboard's own origin, so another website open in your browser can't trigger a switch using your saved login. The preferred pool and the on/off setting are kept in `data/pools.json` across restarts (the saved preferred pool is ignored if you edit the pool list).

**The proxy itself is still a single point of failure.** Give ccminer on each device a second pool that goes straight to a real pool, so devices keep mining if the proxy machine is down.

# Devices showing "Offline" / reconnecting

ccminer disconnects when it receives nothing from its pool for `--timeout` seconds — 300 by default, but **60 as soon as more than one pool is configured**. During a long Verus block (no new job) a phone that rarely finds a share can go that long without hearing anything, so ccminer drops the connection and reconnects, or fails over to its backup pool.

The proxy prevents this: if it hasn't sent a device anything for `minerKeepaliveSec` (default 30), it resends the current share target, which ccminer treats as "nothing changed" and keeps mining. Keep it below ccminer's timeout; `0` disables it.

**Many phones at once:** after a restart of the proxy or the WiFi all miners reconnect in the same few seconds. The proxy takes up to `maxNewConnectionsPerSecond` (default 1000) new connections per second and drops the rest, which then try again after ccminer's `retry-pause`.

Statuses in the device table:

| Status | Meaning |
|---|---|
| Online | connected to the proxy |
| Reconnecting | disconnected less than a minute ago |
| No shares | connected, but no accepted share for much longer than this device normally needs: 6× its average time between shares (hover the status to see it), and at least `staleAfterSec`. The pool's share difficulty is set for the whole fleet, so a single phone can easily go several minutes without a share; that alone isn't flagged |
| Mining elsewhere | not connected, but its ccminer API answers and says it's on another pool (usually its backup pool) — hover for the pool. Its own speed is shown greyed out and is not counted in any totals (fleet, average, tags, chart) |
| Offline | not connected and ccminer not reachable |

If *every* device shows Reconnecting at the same moment, the proxy restarted or its stratum process did. `journalctl -u verusproxy` then shows `worker … died (exit code …)` or a fresh `VerusProxy v…` start line, and `journalctl -u verusproxy-watchdog` shows watchdog restarts. A delayed internal update no longer flips devices to Reconnecting; the dashboard header shows a warning instead.

For a backup pool in ccminer's own config, add `"time-limit": 900` to the backup entry so ccminer returns to the proxy after 15 minutes instead of staying on the backup until it fails. (`"timeout"` is a global ccminer option, not a per-pool one.)

# Remote commands (SSH)

Run shell commands on one device, all devices with a tag, or every device shown in the table, from the dashboard, and see each device's output. It uses Termux's SSH server (port 8022) and the proxy machine's own `ssh` client.

**It is off by default**, because it gives anyone who can use the dashboard a shell on every phone. To turn it on:

1. Set a dashboard login, `"dashboard": { "auth": "user:a-long-password" }`. Remote commands refuse to work without one.
2. Set `"ssh": { "enabled": true }` in `config.local.json` and restart the proxy.
3. On each phone in Termux: `pkg install openssh`, `passwd` (set a password), `sshd`. To start sshd with the phone, add `sshd` to `~/.termux/boot/` (Termux:Boot app).
4. On the proxy machine, **as the user the proxy runs as** (e.g. `pi`): `./deploy/ssh-copy-key.sh`. It creates an SSH key if there is none and installs it on every device the dashboard knows, asking each device's Termux password once. Pass IP addresses to do only some devices. The dashboard's *Setup* button also shows the public key and a one-liner to paste in Termux.

Then use the **Remote commands** panel below the device table: pick the devices (*devices shown in the table*, a tag, or one device; each row's *Run* button picks that device), pick the way in (Termux SSH, other `ssh.ports`, or ADB — see [Device registry](#device-registry-adb)), type a command or click a saved command, and press *Run*. You confirm the exact devices first. Results appear per device as they finish, failures first, with a plain-English hint (sshd not running, key not installed, device unreachable, timed out); *Retry failed* re-runs on just those.

| `ssh` setting | default | |
|---|---|---|
| `enabled` | `false` | |
| `user`, `port` | `eek`, `8022` | Termux sshd |
| `identityFile` | `""` | private key to use; empty = the proxy user's `~/.ssh/id_ed25519` (or ecdsa/rsa) |
| `password` | `""` | log in with this Termux password instead of a key (same password on every device). Keys are still tried first |
| `ports` | `[]` | more ports to choose from in the panel, e.g. `[2022]` or `[{ "port": 2022, "name": "Ubuntu", "user": "root", "password": "..." }]`; a port's own `user`/`password` replace the global ones |
| `hostKeyCheck` | `"accept-new"` | `"off"` = accept any device's host key and remember nothing |
| `timeoutSec` | `60` | a device's command is stopped after this |
| `parallel` | `10` | devices worked on at the same time |
| `allowCustomCommands` | `true` | `false` = only the saved `presets` can be run |
| `presets` | uptime, ccminer running?, battery, disk & memory, stop ccminer, GitHub deploy key | `{ "name": "...", "command": "..." }` buttons |

A useful preset to add, with your own start command: `{ "name": "Restart ccminer", "command": "pkill -f ccminer; sleep 2; cd ~/ccminer && nohup ./ccminer -c config.json > miner.log 2>&1 & echo restarted" }`. Anything that should keep running after the command returns needs `nohup … &` like this, otherwise it stops when the SSH session closes.

**Several SSH servers / ports.** If devices also run SSH on another port (for example a Linux distro inside Termux on 2022), list it in `ports` and pick the port next to the command box; the panel shows which user it logs in as. Only listed ports can be used. Each port gets its own host-key entry, so two servers on one phone don't trip "host key changed".

```json
"ssh": { "enabled": true, "password": "termux-pw", "ports": [ { "port": 8022, "name": "Termux" }, { "port": 2022, "name": "Ubuntu", "user": "root", "password": "ubuntu-pw" } ] }
```

**Password login, no host key checks (trusted LAN only).** If you'd rather skip the key setup:

```json
"ssh": { "enabled": true, "password": "your-termux-password", "hostKeyCheck": "off" }
```

Every device needs that same Termux password (`passwd` in Termux). The password stays in `config.local.json` on the proxy: it is handed to `ssh` through a small helper (`data/ssh-askpass.sh`) and an environment variable, never on a command line, and never sent to the browser or written to the log. Make the file readable only by you: `chmod 600 config.local.json`. The trade-off: with host keys unchecked, anything on your network that answers on a phone's address gets that password. The dashboard login is still required.

How it's kept safe (default settings):
- Keys only. `BatchMode` means ssh never asks for or uses a password, and none is stored.
- Devices are picked by worker name; the proxy uses the address it already knows for that device. The page can't make the proxy connect anywhere else.
- Host keys are remembered per device (trust on first use) in `data/ssh_known_hosts`, so a phone getting a new IP from DHCP is fine, but a different phone answering on a known one is refused. If you reinstall Termux on a device, delete its line from that file.
- Commands can only be sent from the dashboard page itself, with the login.
- Every command is logged per device in `data/ssh-log.jsonl` (time, dashboard user, device, command, exit code, start of the output). The last 30 runs with full output survive restarts in `data/ssh-runs.json`.

# Rejected shares

The device table's **Reject % (1 h)** and the **Shares** card show the last hour, with each reject sorted by what happened just before it (hover for the breakdown and the pool's own reason):

| Cause | What it means | What helps |
|---|---|---|
| after a difficulty change | found just before the pool raised the share difficulty | a fixed difficulty (below) |
| after a reconnect | work from before a reconnect / new extranonce is void | a stable proxy and network; avoid restarts |
| right after a new block | stale: still working on the previous block | normal, a few per block; nothing to do |
| lost connection | the pool connection dropped before it answered | pool / network stability |
| other | none of the above: often a hot or throttling phone, or ccminer itself | check temperature, fewer threads (`-t`) |

**Fixed difficulty on luckpool.** All devices share the proxy's single pool connection, and luckpool adjusts its difficulty ("vardiff"); every change can reject shares that were in flight. luckpool accepts the difficulty in the password: `d=16384` sets a minimum, `d=16384S` makes it fixed. Set it for the whole proxy in `config.local.json` (the pool login then always uses your wallet and this password):

```json
"wallet": "RYourAddress",
"password": "d=16384S"
```

Pick a value close to what vardiff settles on (ccminer logs it as "Stratum difficulty set to …"); higher means fewer, bigger shares. The Pools panel shows how often the difficulty changed in the last hour.

# Run at boot and restart when stalled (Linux / systemd)

Service files are in `deploy/`. Edit `User=` and the paths in `verusproxy.service` (the example assumes user `pi` and `/home/pi/verusProxy`; `which node` shows the node path), then:

```
sudo cp deploy/verusproxy*.service deploy/verusproxy-watchdog.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now verusproxy
sudo systemctl enable --now verusproxy-watchdog.timer
```

- **Starts at boot, restarts on crash** (`Restart=always`). Inside, the proxy already re-forks a crashed stratum worker by itself.
- **Restarts when stalled:** the watchdog runs `node deploy/healthcheck.js`, which reads the dashboard port from your settings. (Older copies of the watchdog checked port 8080 only; if you changed `dashboard.port`, they restarted the proxy every couple of minutes. Copy the new `deploy/verusproxy-watchdog.service` to `/etc/systemd/system/` and run `sudo systemctl daemon-reload`.)
- **What it checks:** every minute the watchdog calls `GET /api/health`, which returns 503 when a stratum worker process has stopped checking in (they report every 5 s). Two failures 20 s apart → `systemctl restart verusproxy`. It needs the dashboard enabled; if you changed `dashboard.port`, change 8080 in the watchdog too.
- Logs: `journalctl -u verusproxy -f` (watchdog restarts: `journalctl -u verusproxy-watchdog`).

### API

`GET /api/health`, `GET /api/stats`, `GET /api/history?range=1h|6h|24h|7d|30d&metric=rep|eff`, `GET /api/pools`, `POST /api/report`.
With header `X-VP-Control: 1`: `POST /api/forget {"worker": "..."}`, `POST /api/devices/add {"devices": [{"name": "phone21", "ip": "192.168.1.61"}], "tag": "Shelf A"}`, `POST /api/tags/{add,remove} {"workers": ["..."], "tag": "..."}`, `POST /api/tags/{create,rename,delete}`.
Remote commands (needs `ssh.enabled`, `dashboard.auth` and header `X-VP-Control: 1`): `GET /api/ssh`, `POST /api/ssh/run {"workers": ["phone01"], "command": "uptime"}` (or `"preset": "Uptime"`), `GET /api/ssh/run?id=...`.
Miner updates (needs `ssh.enabled`, `dashboard.auth` and header `X-VP-Control: 1`): `GET /api/miner`, `GET /api/miner/job?id=...`, `POST /api/miner/{check,build,rollback} {"workers": [...], "restart": true, "stopMining": false, "port": 8022}`, `POST /api/miner/install {"workers": [...], "sha256": "..."}`, `POST /api/miner/add-url {"url": "..."}`, `POST /api/miner/add-device {"worker": "..."}`, `POST /api/miner/{delete,rename} {"sha256": "...", "label": "..."}`, `POST /api/miner/latest`.
Device registry (needs `adb.enabled`, `dashboard.auth` and header `X-VP-Control: 1`): `GET /api/registry`, `POST /api/registry/refresh {"workers": [...]}`, `POST /api/registry/{reconnect,reboot} {"worker": "..."}`, `POST /api/registry/scan`, `POST /api/registry/add-found {"devices": [{"ip": "...", "name": "..."}], "tag": "..."}`, `POST /api/registry/usb-enable {"serial": "...", "name": "..."}`, `POST /api/registry/install-key {"workers": [...]}`, `POST /api/devices/notes {"worker": "...", "notes": "..."}`. ADB commands: `POST /api/ssh/run {"workers": [...], "channel": "adb" | "adbroot", "command": "..."}`.
Pool control (needs `dashboard.auth` and header `X-VP-Control: 1`): `POST /api/pools/switch {"index": 1}`, `POST /api/pools/auto {"enabled": true}`, `POST /api/pools/reset-preferred`.

The dashboard is meant for your LAN. If you expose it to the internet, set `auth` and put it behind HTTPS.
