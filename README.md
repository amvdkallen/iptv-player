# IPTV-player

Eenvoudige lokale IPTV-player voor persoonlijk gebruik: live kanalen (met korte EPG), films en
series (seizoenen/afleveringen), zoeken, categorieën en favorieten.

> **English:** a small local IPTV player for macOS (works in any modern browser). Supports Xtream Codes
> and M3U playlists: live TV with EPG/guide, catch-up, movies and series, search, favourites, keyboard
> zapping, home-network sharing with a PIN and casting (Chromecast, DLNA, AirPlay via Safari).
> Node.js only, no build step. The UI is in Dutch.

**Let op:** dit is alleen een speler. Er zitten geen zenders, films of inloggegevens in; je gebruikt je
eigen abonnement of playlist. Gebruik hem alleen met streams waarvoor je de rechten hebt.

## Vereisten

- Node.js 18 of nieuwer (`brew install node`)
- Voor de desktop-app: macOS met Google Chrome (of Brave)

## Installeren

```bash
git clone https://github.com/amvdkallen/iptv-player.git ~/Projects/iptv-player
cd ~/Projects/iptv-player && npm install
```

## Starten

```bash
cd ~/Projects/iptv-player && npm start
```

Opent http://127.0.0.1:8765 in de browser. Stoppen met Ctrl+C. Zonder automatisch openen:
`npm run serve`. Andere poort: `PORT=9000 npm start`.

Eerste keer (of na het verwijderen van `node_modules`): `npm install`.

### Als desktop-app

`scripts/make-app.sh` bouwt `~/Applications/IPTV-player.app`. Een klik daarop start de server en
opent de player in een eigen Chrome-venster (zonder tabbladen of adresbalk). Cmd+Q sluit het
venster en stopt de server. Klik je nog eens terwijl hij al open is, dan komt het venster naar
voren. Het venster heeft een eigen browserprofiel; favorieten worden daarin bewaard.
Serverlog: `~/Library/Logs/iptv-player.log`. Na een verplaatsing van de projectmap het script
opnieuw draaien.

## Inloggen

- **Xtream Codes**: server-URL (bijv. `http://server:80`), gebruikersnaam, wachtwoord.
- **M3U-link**: plak de link. Is het een Xtream-link (`get.php?username=…&password=…`), dan wordt
  automatisch de Xtream-API gebruikt, zodat series en EPG ook werken.

De gegevens staan alleen in `config.json` in deze map (rechten 600, staat in `.gitignore`).
Uitloggen verwijdert dat bestand.

## Functies

- **Live**: kanaalnummers, *nu op tv* met voortgangsbalk, en een **gids** (knop *Gids* of toets `G`)
  met de komende uren per kanaal. Kanalen met ⏪ kun je **terugkijken** (knop *Terugkijken* in de speler).
- **Zappen**: ↑/↓ volgend/vorig kanaal, cijfers = kanaalnummer, ⌫ = vorig kanaal. Overige toetsen: spatie,
  F (volledig scherm), M (geluid), P (beeld-in-beeld), ←/→ (10 s), Esc. Overzicht via de ⌨-knop.
- **Films en series**: detailscherm (plot, cast, trailer), sorteren (recent toegevoegd, beoordeling, jaar,
  naam), *Verder kijken*-rij, ✓ bij bekeken afleveringen, en de volgende aflevering start vanzelf.
- **Categorieën**: ✎ in de zijbalk → 📌 vastzetten (en ▲ ordenen) of 👁 verbergen. Verborgen categorieën
  tellen niet mee bij *Alle* en zoeken. Filterveld bovenin de zijbalk.
- **Zoeken** negeert hoofdletters, accenten en leestekens; alle woorden moeten voorkomen.
- **Snel**: de grote lijsten worden op schijf bewaard (`.cache/`) en op de achtergrond ververst.

## Thuisnetwerk en casten

- ⚙ → *Delen op het thuisnetwerk* + pincode. Open daarna `http://<ip-van-de-mac>:8765` op iPad of laptop.
  Inloggen, uitloggen en instellingen kan alleen op de Mac zelf.
- **📡 Casten** in de speler:
  - *Chromecast* (in Chrome): kies het apparaat; live gaat als HLS, films als bestand (MKV werkt niet op elke Chromecast).
  - *Tv (DLNA)*: smart-tv's (Samsung, LG, Philips, Sony…) worden gevonden als ze aan staan. Sonos-speakers
    worden herkend maar kunnen geen beeld tonen.
  - *AirPlay*: opent de stream in Safari, daar kies je je Apple TV via het AirPlay-icoon.
  - Tijdens casten zap je gewoon door met ↑/↓; de tv volgt.
- Cast-apparaten krijgen een geheime sleutel in de stream-link (`settings.json`). Zonder sleutel of pincode
  weigert de server verzoeken van buiten deze Mac.
- Je abonnement staat 1 stream tegelijk toe: casten stopt daarom het afspelen op de Mac.
- Beveiliging: de server accepteert alleen verzoeken aan zijn eigen adressen (tegen DNS-rebinding),
  weigert verzoeken van andere websites (CSRF), de proxy haalt alleen ondertekende links op, en na
  herhaald foute pincodes volgt een steeds langere blokkade.

## Hoe het werkt

- `server.js` (Node, geen frameworks) praat met `player_api.php` en proxyt de streams, zodat de
  browser geen CORS-problemen heeft en het wachtwoord nooit in de browser-URL's staat.
- Live: eerst HLS (`.m3u8`, via hls.js); lukt dat niet, dan MPEG-TS via mpegts.js.
- Films/afleveringen: rechtstreeks in de `<video>`; MKV werkt het best in Chrome. Lukt het niet,
  dan geeft **Kopieer URL** een lokale link die je in VLC kunt openen (zolang de server draait).
- Favorieten en de kijkpositie van films/afleveringen worden in de browser bewaard (localStorage).
- Toetsen: `/` springt naar het zoekveld.

Let op: de meeste abonnementen staan maar 1 gelijktijdige verbinding toe. Speel niet tegelijk
op een ander apparaat af.

## Licentie

MIT, zie [LICENSE](LICENSE).
