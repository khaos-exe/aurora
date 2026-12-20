# Northern lights watch

A live 3D globe of the aurora forecast: where the lights are right now, the next chances to see them from any city, the moon, cloud cover and a view from the ground.

Live site: https://khaos-exe.github.io/aurora/

## Data

- Aurora forecast, Kp index and solar wind from NOAA SWPC, refreshed every five minutes.
- Cloud cover from Open-Meteo.
- Earth imagery from NASA Blue Marble.

## Development

```
npm install
npm run dev
```

`npm run build` writes the static site to `dist/`. Pushing to `main` builds and publishes it to GitHub Pages.
