# Dota 2 Draft Analyzer

A draft helper for Dota 2 that suggests heroes and items based on your role,
your team and the enemy picks. Built with the help of Claude Code and AI.

## Features

- Ranked hero suggestions for positions 1 to 5
- Shows the biggest enemy threat and items to counter it
- Rank bracket filter and hero search
- Optional bonus for heroes you play often, using your OpenDota stats

## Run

```sh
./serve.sh
```

Then open http://localhost:8000/app/index.html

## Update the data after a patch

```sh
export STRATZ_API_KEY=your_key   # free at https://stratz.com/api
python3 pipeline/build_data.py
```

## Tests

```sh
node tests/test_scoring.js
python3 tests/test_build_data.py
```

Data comes from OpenDota, STRATZ and dotaconstants.
