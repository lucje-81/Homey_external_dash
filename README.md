# Homey Web Dashboard in Docker

Je Homey-dashboards in elke browser op je netwerk: pc, tablet aan de muur, tv. Draait als Docker-container naast je
Homey Self-Hosted Server (of gewoon naast een Homey Pro).

De weergave is een fork van **[Web Dashboard](https://github.com/stefan-schweiger/dev.schweiger.dashboard)** van
Stefan Schweiger (GPL-3.0, versie 1.4.1, zie `frontend/UPSTREAM.md`). Die toont je echte Homey-dashboards, met de
ingebouwde widgets én de widgets van apps. Deze versie vult aan wat er nog ontbrak, en zet er een eigen server voor:

**Bijgebouwd in deze fork**
- Nederlandse interface (volgt de taal van je Homey)
- Apparaatvenster met alle tabbladen: moduskiezer, knoppen, sensoren, batterij en media
- Bewerken in de browser: widgets toevoegen (ingebouwde en app-widgets), kolommen toevoegen en verwijderen, dashboards
  aanmaken, hernoemen en verwijderen, de tekst van notities aanpassen
- Webpagina-widgets die inbedden weigeren, toont de server alsnog
- Flows kunnen een dashboard tonen of een widget uitlichten, op één scherm of op alle
- Wisselen van dashboard met symbolen bovenaan (🏠 💡 🔥 …), in eigen volgorde te slepen, ook in kioskmodus
- Licht, donker of automatisch thema
- Kolommen die samen eindigen (de ruimte wordt tussen de widgets verdeeld), per kolom uit te zetten
- Een widgettitel die een ander dashboard opent
- Camera's in eigen verhouding (16:9, 4:3, staand …), passend of vullend
- Live camera: **geluid** aan/uit, en **spreken** via de microfoon van het scherm (alleen via https, en alleen als de stroom geluid terug toelaat; een camera die dat niet doet, meldt de widget). Geeft Homey geen geluid door (Reolink-deurbel), dan kan de stroom uit een eigen go2rtc komen: zie *Camera met geluid en spreken (go2rtc)*
- Eigen widgets vanuit de server: **Spotify** (zoeken, playlists, wachtrij, toestellen) en **Radio** (zenders zoeken,
  favorieten, spelen op Homey-luidsprekers, UPnP/DLNA-spelers op het netwerk of het scherm zelf)
- Een Android Auto-app voor de auto (zie verder)
- Samen met de app [Compact Widgets](https://github.com/lucje-81/Homey_compact_widgets): compacte widgets voor energie,
  verwarming, laadpaal, huishoudtoestellen, poorten, tv en muziek

**De server**

| Web Dashboard als Homey-app | Deze Docker-versie |
|---|---|
| Elke gekoppelde browser krijgt de API-sleutel | De sleutel blijft op de server; browsers krijgen hem nooit te zien |
| Eén sleutel voor iedereen; afmelden = sleutel vervangen | Aanmelden met wachtwoord; alle browsers afmelden = één bestand wissen |
| Elke browser heeft een eigen live-verbinding met Homey | Eén verbinding met Homey, gedeeld door alle schermen |
| Draait op je Homey | Draait los van Homey; een firmware-update breekt hem minder snel |
| Alleen via `homeylocal.com` | Eigen adres en poort; later makkelijk achter een reverse proxy met HTTPS |

## Wat je nodig hebt

- Docker met Docker Compose op je pc
- Het lokale adres van je Homey
- Een **API-sleutel** van je Homey

### De API-sleutel

Maak een sleutel aan in [my.homey.app](https://my.homey.app) → **Instellingen → API-sleutels**, met deze rechten:
apparaten (lezen + bedienen), flows (lezen + starten), moods, zones, logica, notificaties, apps (lezen), gebruikers,
insights, energie, systeem (lezen) en **dashboards (lezen)**.

> Het formulier in my.homey.app bood volgens de maker van Web Dashboard geen dashboardrecht aan. Zie je dat recht niet,
> kijk dan op de instellingenpagina van de Web Dashboard-app: daar staat een commando dat een sleutel met precies de
> juiste rechten aanmaakt.

Wil je ook kunnen **bewerken** vanuit de browser (knop *Bewerken*: widgets, kolommen, dashboards), geef de sleutel dan
`homey.dashboard` in plaats van `homey.dashboard.readonly`. Geef de sleutel nooit meer rechten dan nodig: iedereen die het dashboard kan openen,
kan alles wat de sleutel mag.

## Installeren

```bash
# 1. In deze map:
cp .env.example .env
# 2. Vul HOMEY_URL, HOMEY_TOKEN en DASHBOARD_PASSWORD in .env in
# 3. Bouwen en starten:
docker compose up -d --build
# 4. Logboek bekijken (je moet "Realtime naar Homey: verbonden" zien):
docker compose logs -f
```

Open daarna `http://<ip-van-je-pc>:8080` in een browser op je netwerk.

Een bepaald dashboard meteen openen: `http://<ip-van-je-pc>:8080/?dashboard=Woonkamer` (naam of id).

### HOMEY_URL

- **Homey Pro:** `https://192-168-1-50.homey.homeylocal.com` (je IP met streepjes) of `http://192.168.1.50`.
- **Self-Hosted Server:** het adres en de poort waarop je je SHS lokaal bereikt.
- Werkt het `homeylocal.com`-adres niet vanuit Docker, dan blokkeert je router of Pi-hole waarschijnlijk DNS-namen die
  naar een intern IP wijzen (*DNS rebinding protection*). Gebruik dan het gewone `http://`-adres.

Snel testen of het adres en de sleutel kloppen, vanaf de pc:

```bash
curl -H "Authorization: Bearer <sleutel>" <HOMEY_URL>/api/manager/system/
```

## Gebruik

- **Wandtablet:** open de pagina in Fully Kiosk Browser (Android) of zet hem als webapp op het beginscherm (iPad: Delen →
  Zet op beginscherm). Zet op een iPad *Automatisch vergrendelen* op *Nooit*. Een tablet blijft standaard 365 dagen
  aangemeld (`SESSION_DAYS`).
- **Bewerken:** *Bewerken* rechtsboven. Elke widget krijgt een menu (•••) om hem te verplaatsen, in te stellen of te
  verwijderen. Verslepen kan ook, zoals in de Homey-app: houd een widget even ingedrukt (met een muis: indrukken en
  bewegen), sleep hem naar een andere plaats in eender welke kolom en laat los; een blauwe lijn toont waar hij komt; onder elke kolom staat *Widget toevoegen* en een prullenbak (alleen voor een lege kolom), naast de laatste
  kolom *Kolom toevoegen*. Dashboards aanmaken, hernoemen en verwijderen doe je via de naam linksboven. Alles wordt
  meteen op je Homey bewaard en is dus ook in de Homey-app te zien. Alle soorten widgets kunnen toegevoegd en ingesteld
  worden, ook zones, zonebediening, sensoren, camera's en webpagina's.
- **Plattegrond:** *Nieuw dashboard* → soort *Plattegrond*: schermvullend een afbeelding van je woning met de toestellen
  erop, in plaats van kolommen. In *Bewerken* maak je elke wijziging ongedaan met ↶ (Ctrl+Z) en herhaal je ze met ↷
  (Ctrl+Y of Ctrl+Shift+Z). In *Bewerken*: sleep een afbeelding van de verdieping erop (of *Afbeelding plattegrond*),
  *Toestel toevoegen* en sleep het naar zijn plaats, × haalt het weg, *+ Verdieping* voor nog een verdieping (tik op de
  naam van de gekozen verdieping om ze te hernoemen), *Namen tonen* aan of uit. Daarna: tik op een lamp, stopcontact of
  ventilator om die aan of uit te zetten, houd ze ingedrukt voor de pop-up met alle instellingen; een tik op elk ander
  toestel (vaatwas, tv, ketel …) opent meteen die pop-up. Per toestel om te draaien in *Bewerken* met het blauwe knopje
  (⏻ = tik schakelt, ☰ = tik opent de instellingen).
  Lampen die branden lichten geel op, thermostaten en temperatuursensoren tonen de temperatuur, een open deur of raam
  wordt rood, beweging blauw. De plattegronden blijven in de datamap van de container; de Homey-app toont dit dashboard leeg.
  **DXF:** sleep een DXF-tekening op de verdieping (of kies ze met *Afbeelding plattegrond*): kies welke lagen meekomen
  (maatvoering, arcering en meubilair staan eerst uit) en de kleur van de lijnen (licht, donker op wit, of de kleuren van
  de tekening). De server maakt er een scherpe SVG van, met de teksten; *Lagen* kiest later andere lagen. Een DWG eerst
  als DXF bewaren (in je CAD-programma, of met het gratis DWG TrueView).
- **Achtergronden:** *Bewerken* → dashboardmenu → *Naam, symbool en achtergrond*: een afbeelding achter het hele dashboard;
  bij een widget onder *Widget bewerken* → *Achtergrond* een afbeelding achter die widget. Sleep een afbeelding (JPEG,
  PNG, WebP, GIF, tot 12 MB) op het vak, tik erop om er een te kiezen, of geef een webadres. Daarna: hoe zichtbaar
  (5–100 %), hoeveel vervaging en, voor een dashboard, scherm vullen / hele afbeelding / herhaald. *Geen afbeelding*
  haalt ze weg. Opgeladen afbeeldingen blijven in de datamap van de container (`backgrounds/`).
- **Widgets kopiëren:** *Bewerken* → ••• van een widget → *Widget dupliceren* (een kopie er recht onder) of *Widget kopiëren*;
  daarna onder elke kolom, ook op een ander dashboard, de knop met het klembord om hem daar onderaan te plakken.
  De kopie neemt de instellingen mee (ook die van app-widgets, zoals de Ruimte-widget). De kopie blijft in deze browser.
- **Camera's groter of hoger:** *Bewerken* → camerawidget → *Widget bewerken* → *Beeld*. Kies de *Verhouding* (bv.
  *Hoog (3:4)* of *Zeer hoog (9:16)* voor een deurbel, of *Zoals de camera het stuurt*) en de *Weergave*: *Vullend*
  (randen vallen weg) of *Volledig beeld* (met balken). Dit geldt alleen in het webdashboard, voor alle schermen; het
  dashboard op Homey verandert niet. Bewaard in `./data/widget-layout.json`.
- **App-widgets** draaien standaard afgeschermd: ze kunnen niets buiten hun eigen app bereiken. Werkt een widget niet
  goed, open dan *Bewerken* → widget → *Widget bewerken* en kies hoe hij draait:
  - **Afgeschermd** (standaard): veiligst.
  - **Afgeschermd met opslag**: voor widgets die iets in de browser willen bewaren.
  - **Vertrouwd**: zoals in de Homey-app; de widget kan dan alles wat de API-sleutel mag. Alleen voor apps die je vertrouwt.

  Je keuze wordt in `./data/widget-modes.json` bewaard en geldt voor alle schermen.
- **Symbolen in plaats van de naam:** *Instellingen* → *Dashboards bovenaan* → *Symbolen* toont bovenaan één symbool per
  dashboard naast elkaar (het getoonde licht op); tik erop om te wisselen. Bewerken en Instellingen worden 🛠️ en ⚙️, ⋯
  opent het dashboardmenu. Het symbool van een dashboard kies je bij het aanmaken, of later via ⋯ → *Naam en symbool*;
  de proxy bewaart het, dus elke browser toont hetzelfde. Een dashboard zonder symbool toont zijn eerste letter. De keuze
  geldt per browser; voor één adres kan het ook met `?nav=icons` of `?nav=name`. Houd een symbool ingedrukt en sleep het om de
  volgorde te wijzigen (met de muis: gewoon slepen); de proxy bewaart de volgorde, ook het dashboardmenu volgt ze. Ook in kioskmodus, om snel te
  wisselen: dan zonder ⋯, 🛠️ en ⚙️, en na twee minuten zonder aanraking terug naar het eigen dashboard.
- **Kolommen eindigen samen:** kolommen die bijna even lang zijn als de langste eindigen op dezelfde hoogte. In een kolom
  met meerdere widgets komt het verschil tussen de widgets (de eerste blijft bovenaan, de laatste zakt naar de
  gemeenschappelijke onderkant); een kolom met één app-widget laat die widget zoveel hoger worden. Welke kolommen: van de langste naar
  beneden, tot een duidelijke sprong (meer dan 8% van de langste); een kolom die duidelijk korter is, blijft zoals ze is.
  Niet in bewerkmodus; uit te zetten bij *Instellingen* → *Kolommen eindigen samen* (per browser).
  Een kolom die haar eigen hoogte moet houden: in bewerkmodus ⇕ onder de kolom uitzetten (per dashboard bewaard).
- **Radio:** webradio vanuit deze server: zenders zoeken (radio-browser.info; zonder zoekterm de populairste in België),
  favorieten (op de server bewaard, voor elk scherm), wat de zender nu speelt, en kiezen waar het speelt:
  - *Via Homey*: elk Homey-toestel met een Flow-kaart om een adres af te spelen (zoals *Play URL* van de Sonos-app);
  - *Op het netwerk*: spelers die een stream via UPnP/DLNA aannemen (Sonos, veel receivers zoals Marantz, Denon, Yamaha).
    *Zoek spelers op het netwerk* vraagt elk adres van het netwerk van je Homey af (werkt ook vanuit Docker's eigen
    netwerk). Een ander of groter netwerk: `RADIO_SCAN=192.168.1.0/24` in `.env` (meerdere met komma's);
  - *Dit scherm*: de tablet of pc zelf (de stream loopt via deze server, zodat ook http-zenders spelen).
  Toevoegen in bewerkmodus: *Widget toevoegen* → *Dit dashboard* → *Radio*. Een Sonos in een groep speelt via de
  speler die de groep leidt.
- **Titel als link:** in de instellingen van een widget, onder *Titel*, kies je bij *Titel opent* een ander dashboard.
  Tik je dan op de titel (met een klein pijltje erachter), dan opent dat dashboard. Niet in bewerkmodus. Bewaard door
  de Docker-proxy, voor elk scherm; de Homey-app merkt er niets van.
- **Spotify:** rechtstreeks vanuit deze server (niet via Homey): wat speelt met de albumhoes, afspeelknoppen, shuffle en
  herhalen, volume, het Spotify Connect-toestel waarop het speelt (tik om te wisselen), en daaronder drie tabbladen met
  een vaste hoogte: *Playlists* (tik een playlist voor haar nummers; een nummer tikken speelt vanaf daar), *Zoeken*
  (nummers, artiesten, albums en playlists) en *Wachtrij* (wat nu speelt en wat volgt; met + zet je een nummer erbij).
  Spotify toont alleen de nummers van je eigen playlists; die van anderen speel je in hun geheel af.
  In de lijst met toestellen staan ook je tv's met een Spotify-app (via hun Flow-kaart *Start applicatie*, zoals LG):
  aantikken zet de tv aan, start Spotify erop en zet de muziek erheen zodra de tv zich bij Spotify meldt. Google-speakers
  (Cast) geeft Spotify pas door als er al iets op speelt; welke toestellen Spotify meldt, staat in de log. Werkt in het webdashboard (de Homey-app toont de pagina niet, want die vraagt de aanmelding van dit dashboard).
  1. Maak op developer.spotify.com (met je Premium-account) een app aan: *Web API* aangevinkt, als *Redirect URI*
     `https://<adres van je dashboard>/spotify/callback`.
  2. Zet de *Client ID* en het *Client secret* in `.env` als `SPOTIFY_CLIENT_ID=` en `SPOTIFY_CLIENT_SECRET=`, en start
     de container opnieuw (`docker compose up -d --build`).
  3. In bewerkmodus: *Widget toevoegen* → *Dit dashboard* → *Spotify* (een Webpagina naar `/spotify/widget`), dan in de
     widget *Spotify koppelen* en aanmelden bij Spotify. De sleutels blijven in `data/spotify.json` op de server.
  Ook als losse pagina op `/spotify/widget`. Spotify staat voor zulke apps maximaal vijf gebruikers toe, en vraagt
  Premium van de eigenaar.
- **Licht of donker:** *Instellingen* → *Thema*: *Automatisch* volgt het toestel (de licht/donker-instelling van je
  computer, tablet of gsm), of kies *Altijd licht* of *Altijd donker* voor deze browser. App-widgets volgen mee. Voor
  één adres kan het ook met `?theme=dark` of `?theme=light`.
- **Taal:** de taal van je Homey. Een andere kiezen kan met `DASHBOARD_LANGUAGE` (`nl` of `en`) in `.env`. Teksten in
  app-widgets komen van de app zelf.
- **Webpagina-widgets:** weigert een pagina om ingebed te worden (zoals veel routers en Google), dan haalt de server ze
  op en toont ze afgeschermd. Dat werkt voor eenvoudige pagina's; pagina's waarvoor je moet inloggen werken zo meestal
  niet. Alleen adressen die in een webpagina-widget staan, worden opgehaald.
- **Afmelden:** *Instellingen* → *Afmelden*. **Alle browsers afmelden:** wis `./data/session-secret` en herstart (`docker compose restart`).
- **Fout `EACCES: permission denied` op `/data`:** met deze versie past de container de rechten van `./data` zelf aan.
  Bij een oudere versie: `chown 1000:1000 data` en `docker compose restart`.
- **Gezondheid:** `http://<ip>:8080/healthz` toont of de verbinding met Homey er is.

## Camera met geluid en spreken (go2rtc)

Sommige camera's (een Reolink-deurbel) geven via Homey alleen beeld door. Dan haalt een tweede container, **go2rtc**,
de stroom rechtstreeks bij de camera (RTSP): met geluid dat de browser kan afspelen, en met de microfoon van het scherm
terug naar de luidspreker van de deurbel.

1. Zet in de camera RTSP aan (Reolink: Instellingen → Netwerk → Geavanceerd → Poortinstellingen, RTSP op 554) en in de
   camera-instellingen *Audio opnemen*.
2. Vul in `.env` in (zie `.env.example`): `GO2RTC_URL=http://go2rtc:1984`, `GO2RTC_HOST_IP` (het adres van deze pc),
   `DOORBELL_IP`, `DOORBELL_USER` en `DOORBELL_PASSWORD`. Andere camera's: voeg ze toe in `go2rtc.yaml`.
3. `docker compose up -d --build` (start ook go2rtc).
4. Dashboard → *Bewerken* → camerawidget → *Widget bewerken* → *Beeld* → **Stroom**: `go2rtc: deurbel`.

Beeld en geluid gaan van go2rtc rechtstreeks naar de browser op poort **8556** (TCP en UDP). Thuis werkt dat meteen;
van buitenaf alleen als je poort 8556 doorstuurt in je router. Spreken loopt via een aparte stroom (`deurbel_spreken`),
zodat de belknop werkt zolang niemand spreekt: een Reolink-deurbel negeert zijn knop tijdens het terugpraten.

### De deurbel op een tv (Google Cast)

Met `CAST_KEY` in `.env` (maak er een met `openssl rand -hex 16`) is elke go2rtc-stroom ook een video-adres voor een tv
met Google Cast, zonder aanmelden: `http://<deze pc>:8080/tv/<CAST_KEY>/deurbel.mp4` (of `.m3u8` voor HLS). Een flow
*Als er aangebeld wordt → en de tv staat aan → Cast een video* met dat adres zet de deurbel op de tv. De sleutel is het
enige slot: deel het adres niet, en kies een nieuwe sleutel als dat toch gebeurd is. Het adres geeft alleen het beeld
van een camera, geen dashboards of toestellen. Via Cast loopt het beeld enkele seconden achter.

Standaard (`CAST_MODE=browser`) opent de server de **webbrowser van de LG-tv** op een deurbelpagina met dezelfde snelle WebRTC-verbinding als het dashboard (bijna geen vertraging); de eerste keer vraagt de tv of de koppeling mag (bevestigen met de afstandsbediening). Daarna start hij de app die openstond opnieuw. `CAST_MODE=cast` gebruikt Google Cast: dat werkt op meer tv's, maar loopt zo'n 20 seconden achter.

Automatisch: met `CAST_TVS` in `.env` (zie `.env.example`) zet de server zelf, zodra er aangebeld wordt, de deurbel op
elke tv die op dat moment aanstaat, en haalt hem er na `CAST_SECONDS` (60) weer af. Een tv die uit staat, blijft uit.
Daarvoor is geen flow nodig, en ook de Chromecast-app van Homey niet (die verbindt met de Cast van een LG-tv niet
altijd stabiel). Testen zonder aan te bellen: open aangemeld `/local/doorbell-cast/test`.

## Inzichten

In het dashboardmenu (tik op de naam bovenaan, of ⋯ bij de symbolen) opent **Inzichten** de Insights van Homey op een eigen pagina. Met **+** kies je logs: van elk toestel, elke app en Homey zelf, zoekbaar en meerdere tegelijk. Elke log krijgt een eigen grafiek, allemaal over dezelfde periode (1 uur tot 2 jaar), zodat je ze onder elkaar kunt vergelijken. Met × haal je een grafiek weg. De keuze en de periode worden per browser onthouden.

## Homey Energie

Wat Homey's eigen Energie-scherm toont, als widget: voeg een **webpagina**-widget toe met het adres
`https://<je dashboard>/energy/widget` (of open die pagina rechtstreeks).

- **Nu**: de stromen tussen zon, net, batterij en huis, met bolletjes die in de richting van de stroom lopen (sneller
  naarmate het vermogen groter is), en wat nu het meest verbruikt per zone; tik een zone om haar toestellen te zien
- **Dag, Week, Maand, Jaar**: van het net, verbruikt, zon, naar het net, gas en water; tik een waarde om ze als staafjes
  per uur / dag / maand te zien; bladeren met ‹ ›; de toestellen die het meest verbruikten
- **Kosten**: wanneer in Homey Energie een tarief staat
- De widget is overal even hoog, op elk tabblad

## Beveiliging

- De container is gemaakt voor je **thuisnetwerk**. Zet poort 8080 niet open in je router.
- Stel altijd een `DASHBOARD_PASSWORD` in, tenzij je iedereen op je wifi (ook gasten) je huis laat bedienen.
- Wijzigingen (`PUT`, `POST`, …) worden alleen aanvaard vanaf de eigen pagina: andere websites kunnen je Homey niet via
  een browser op je netwerk aansturen.
- Wil je het later van buitenaf gebruiken: zet er een reverse proxy met HTTPS voor (Nginx Proxy Manager, Traefik,
  Caddy, of een Cloudflare/Tailscale-tunnel), stel `TRUST_PROXY=true` in en gebruik een sterk wachtwoord.

## Flows: dashboard tonen of widget uitlichten

Elke browser die het dashboard opent, meldt zich als **scherm**. De naam zie en wijzig je in *Instellingen* → *Dit
scherm* (bv. "Gangtablet"). Een Homey-flow stuurt de schermen aan met een HTTP-verzoek naar de container. Daarvoor heb
je een flowkaart voor HTTP-verzoeken nodig; heb je die nog niet, zoek dan in de Homey App Store op "HTTP request".

De **flow-sleutel** staat bij het starten in het logboek (`docker compose logs | grep Flow-sleutel`) en in
`./data/flow-key`. Je kunt ook zelf een kiezen met `FLOW_KEY` in `.env`.

| Wat | Adres (GET of POST) |
|---|---|
| Dashboard tonen | `http://<ip>:8080/flow/show-dashboard?key=<sleutel>&dashboard=Woonkamer&screen=Gangtablet` |
| Widget uitlichten | `http://<ip>:8080/flow/highlight?key=<sleutel>&dashboard=Woonkamer&widget=Laadpaal&size=large&seconds=60&screen=all` |
| Uitlichten sluiten | `http://<ip>:8080/flow/close-highlight?key=<sleutel>&screen=all` |
| Schermen opvragen | `http://<ip>:8080/flow/screens?key=<sleutel>` |

- `dashboard`: naam of id. `widget`: de titel van de widget, of de naam van het apparaat of de zone die hij toont.
- `screen`: de naam van een scherm, of `all` (standaard).
- `size`: `large` (standaard, met rand) of `fullscreen`. `seconds`: na hoeveel seconden het vanzelf sluit (leeg = blijft).
- `onclose`: de naam van een flow die start wanneer iemand het uitlichten op een scherm sluit, of wanneer de tijd om is.
  Geef die flow als trigger *Deze flow is gestart*; de API-sleutel heeft dan ook het recht om flows te starten nodig.
- Een fout (onbekend dashboard, widget of scherm) geeft een melding met wat er wel bestaat.
- Wie op een scherm het uitlichten sluit, sluit het op alle schermen.

## Meldingen vanuit een flow

Een pop-up bovenop het dashboard, op één scherm of op alle schermen, met of zonder geluid.

- **Met Compact Widgets** (vanaf 0.35): de actiekaart *Toon melding op het webdashboard*. Kies de tekst (tags mogen),
  het scherm (de namen uit *Instellingen* → *Dit scherm*, of *Alle schermen*), de soort (info, waarschuwing, alarm),
  hoe lang hij blijft (0 = tot je erop tikt), geluid aan of uit en eventueel een dashboard dat mee opengaat. De
  container vertelt de app zelf welke schermen en dashboards er zijn; geen sleutel nodig.
- **Met een HTTP-verzoek:** `http://<ip>:8080/flow/message?key=<sleutel>&text=Wasmachine%20klaar&screen=Gangtablet&kind=info&seconds=10&sound=on&dashboard=Woonkamer`
- Tik op een melding om ze te sluiten; een balkje onderaan toont hoe lang ze nog blijft. Geluid kan pas nadat het scherm
  één keer aangeraakt werd (zo werken browsers).

## Auto-app (Android Auto)

Met de app **Homey Auto** ([github.com/lucje-81/homey_android_auto](https://github.com/lucje-81/homey_android_auto))
bedien je je Homey vanuit Android Auto. De app praat met deze container, niet rechtstreeks met Homey: de API-sleutel
blijft hier.

1. **Een dashboard voor de auto:** maak een (gewoon) dashboard, bv. "Auto", en zet in het dashboardmenu (de naam
   linksboven) **Tonen in de auto-app** aan. Een autootje achter de naam toont welke dashboards in de auto staan. In
   *Bewerken* staat boven zo'n dashboard wat de auto ervan toont en welke widgets niet.
2. **Een gsm koppelen:** *Instellingen* → *Auto-app* → geef de gsm een naam, controleer het **adres** (het
   https-adres dat ook buitenshuis werkt, bv. `https://luc-homey.ddns.net`) en tik op *Gsm koppelen*. Doe je dat op de
   gsm zelf, dan opent *Openen in de Homey Auto-app* de app met alles ingevuld. Anders neem je het adres en de sleutel
   over in de app.
3. **Ontkoppelen** doe je op dezelfde plaats; de sleutel werkt dan meteen niet meer.

**Wat de auto toont:** elke kolom wordt een tabblad (hooguit 4), elke widget een groep regels.

| Widget | In de auto |
|---|---|
| Apparaten (gekozen, favorieten, van een zone), licht, lichtgroep, zonelichten | Regel met schakelaar; met meer bediening (dimmen, modus…) een eigen scherm |
| Thermostaat | Scherm met − en +, en de modus |
| Sensoren, variabelen (getal/tekst) | Regel met de waarde |
| Variabele ja/nee | Schakelaar |
| Flows, moods (gekozen, favorieten, van een zone) | Regel die start bij een tik |
| Camera's, grafieken, webpagina's, app-widgets, notities, tijdlijn, energie, weer, … | Niet (Android Auto laat dat niet toe) |

Een poort die je in de app Compact Widgets aan zijn eindschakelaars koppelde (tabblad *Poorten*), toont in de auto
dezelfde toestand als de poortwidget: *Dicht, Gaat open, Open, Gaat dicht, Halverwege gestopt* (live bijgewerkt).

Dimmen en rolluiken gaan met vaste standen (0, 25, 50, 75, 100 %), een slot ontgrendelen en het alarm uitschakelen
vragen een bevestiging.

**Beveiliging:** elke gsm heeft een eigen sleutel (alleen gehasht bewaard in `./data/app-tokens.json`). Met die sleutel
kan de app alleen de auto-dashboards lezen en alleen bedienen wat erop staat; niet de rest van je Homey, en niet het
webdashboard. Tien foute sleutels na elkaar vanaf één adres: vijf minuten wachten. Zet `TRUST_PROXY=true` achter Caddy.

## Wat (nog) niet werkt

- Een flow sturen gebeurt met een HTTP-verzoek (zie hierboven), niet met eigen flowkaarten zoals in de app-versie.
- De widget met dynamische stroomprijzen is niet getest.
- Bij een zone-widget kies je de zone en de opties; de filter op apparaatsoorten neemt hij over zoals hij in de
  Homey-app ingesteld is (standaard: alle).
- Webpagina's waarvoor je moet inloggen, werken via de server meestal niet.
- De pictogrammen van de nieuwe bedieningen zijn eigen tekeningen, niet die van Athom.
- Een ingebouwde widgetsoort die Athom later aan de Homey-app toevoegt, kent dit dashboard pas na een aanpassing: hij
  toont dan *"… is only available in the Homey mobile app"*. Homey heeft geen lijst van zijn ingebouwde widgets in de API.
- Het privé-startscherm uit de Homey-app (*Aanpassen*) staat alleen op dat toestel, niet in Homey: maak het hier als
  gewoon dashboard.

Het formaat van de dashboards is niet officieel gedocumenteerd door Athom. Een Homey-update kan dus iets veranderen.
Nieuwe widgets en notitieteksten worden bewaard zoals de Homey-app ze verwacht (afgeleid uit hoe de widgets ze lezen),
maar controleer de eerste keer of ze in de Homey-app goed verschijnen.

## Bijwerken

```bash
git pull
docker compose up -d --build
```

Nieuwere versies van Web Dashboard worden niet automatisch overgenomen: de frontend staat in `frontend/` en wijkt
intussen af. `frontend/UPSTREAM.md` beschrijft hoe je wijzigingen van de maker samenvoegt.

## Hoe het werkt

```
Browser ──► Deze container :8080 ─────────────────────────────► Homey
            ├─ /            Web Dashboard (statische bestanden)
            ├─ /api/*       doorgestuurd mét API-sleutel   ───►  /api/*
            ├─ /socket.io   eigen realtime-server  ◄── één verbinding ──►  Homey realtime
            ├─ /local/*     widgetmodi, schermen, uitlichten, webpagina's (./data)
            ├─ /flow/*      aanroepen vanuit Homey-flows (met flow-sleutel)
            ├─ /app/v1/*    de auto-app (met de sleutel van de gsm, alleen de auto-dashboards)
            └─ rest         doorgestuurd zonder sleutel     ───►  app-widgets, iconen
```

## Licentie

GPL-3.0, net als Web Dashboard, waarop dit gebouwd is. Voor eigen gebruik mag je alles aanpassen; deel je een aangepaste
versie, dan valt die ook onder GPL-3.0.
