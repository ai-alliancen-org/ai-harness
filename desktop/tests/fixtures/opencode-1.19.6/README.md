# OpenCode 1.19.6: optagede tilladelsesforespørgsler

Her ligger rigtige `permission.asked`-forespørgsler fra OpenCode 1.19.6, den version Aura starter (`VERSION` i `core/engine.cjs`). De er optaget 22. december 2026 med `scripts/record-opencode-contract.cjs`, en falsk model på 127.0.0.1 og ingen nøgler. `tests/opencode-contract.test.cjs` bruger dem. Formatet, sættene, pladsholderne og vejledningen til en ny optagelse står i `../opencode-1.18.33/README.md`.

Optaget på macOS 27.2 arm64, Aura `0eb6637` med ucommittede ændringer (feltet `aura`): i `desktop/core` kun versionsnummeret, og de afhængigheder, der står i `desktop/package.json` sammen med denne mappe. Binæren er hentet af `npm run runtime:prepare` og kontrolleret mod `integrity` i `runtime-lock.json`. Søgningerne brugte ripgrep 15.0.0.

## Sammenlignet med 1.19.5

Alle sæt er samme dag også optaget med 1.19.5-binæren på samme Aura-kode. De 113 forløbsoptagelser og sættene `direkte`, `politik`, `skal` og `gentagelse` har de samme filer, former, rækkefølger, afgørelser og udfald. Tilbage er kun tidspunkter, id'er, portnumre, logfilernes størrelse, filernes rækkefølge i ét `glob`-svar, en tom linje sidst i ét `grep`-svar, og hvor optageren afkorter sandkassens lange kommandolinje (mappernes stier er ikke lige lange). Kørslen med 1.19.5 ligger ikke i repoet.

Mod det sæt, der ligger i `../opencode-1.19.5/`, er der én forskel mere, og den er Auras: Godkendte søgninger uden for projektet giver nu resultater i `plan-git`, `samtale-git`, `git-foraelder` og `politik/uden-sandkasse.json`. Søgevagten blev rettet 10. november 2026, og kun `byg-git-soeg` og `byg-uden-git-soeg` blev optaget igen dengang. Forespørgslerne er de samme.

## Motoren kan miste slutningen af et langt output

Trinnet `bash-langt-output` kører `seq 1 40000`. OpenCode holder op med at læse, når kommandoen slutter, også når der stadig ligger output, den ikke har læst (`packages/opencode/src/tool/shell.ts`, samme fil i 1.19.5 og 1.19.6). Så gemmes kun begyndelsen, typisk 128 KB, og svaret siger det ikke. Det skete i tre af seks kørsler af `byg-git-soeg` med 1.19.5 og i tre af seks med 1.19.6. Det er ikke nyt: `../opencode-1.19.5/direkte/mapper.json` fra 5. november har kun 34.619 af de 40.000 linjer.

Kontrakttesten kræver hele outputtet i `byg-git-soeg` (`grep-tool-output` skal finde linje 39999). Forløbet er derfor optaget tre gange, og den tredje optagelse ligger her. Fejler kun den påstand efter en ny optagelse, så optag forløbet igen med `node scripts/record-opencode-contract.cjs forloeb/byg-git-soeg`.

Optagelserne er fra før, Aura fik pluginet i `desktop/core/engine-output.cjs`, som venter med at melde kommandoen lukket, til dens output er læst. Med pluginet kom alle 40.000 linjer med i ni af ni kørsler af forløbet. `politik` og `forloeb` optages gennem Auras motor og får pluginet med; `direkte` starter OpenCode uden Auras plugins og kan stadig miste slutningen.

## Ikke målt igen

De tre punkter, hvor Aura svarer, før OpenCode spørger, står i `../opencode-1.19.5/README.md`. De gælder også her. Kun macOS arm64 er optaget.
