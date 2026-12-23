// Yalnızca zamanlayıcı: ana kısmın zamanlayıcıları pencere küçültülünce saniyede bire iner, işçininkiler inmez.
addEventListener('message', (e: MessageEvent<number>) => setInterval(() => postMessage(0), e.data))
