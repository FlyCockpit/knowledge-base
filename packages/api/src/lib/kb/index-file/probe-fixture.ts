/**
 * Reader-pool start probe fixture: a format-2 index file (binary_int8_rescore, 8 dims, one
 * document with the chunk "index probe"), built by the real writer and stored gzip + base64 so
 * the server can probe a file open without ever reaching the writer. `writer.test.ts` checks
 * that it still opens, probes and matches the rendered DDL.
 */
import type { ExpectedIndexMeta } from "./reader";

export const PROBE_EXPECTED: ExpectedIndexMeta = {
  generationId: "probegenprobegenprobegen",
  kbId: "probekbprobekbprobekbpro",
  commitSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  fingerprint: "fp-test",
  dimensions: 8,
  chunkCount: 1,
  documentCount: 1,
};

export const PROBE_FTS_TERM = "probe";

export const PROBE_INDEX_GZIP_BASE64 = [
  "H4sIAAAAAAACA+3d7W/bxh0H8DtJsSTLtpJimWB4Ri5KAUoNncoOGrRe3U62mUaIIqeyvDQtAo4SzxJriVTJk2MnyIOabsNeDkP/",
  "gP4B28u+3gbs1bK/IMCAvRr6ahjSF2tfBANJPT9gAdYXq/f9wI7IO+ru+DvyLiQlePf9vCE427fshibYZXKaUEp+whghZJYQMk/6",
  "YoSQ0MA6Jf/ZLLn0+dP5+L/I/MwXZGEv/qe5hwup2Fext2b/Mnsj+izaCLfCsZkvCAAAwLDafDhx/jxtLwmtXOeVWss8UA1TvNlf",
  "mt8qKtmSwkrZzbzC+ukpQ2e5Qkl5Tymym8XcjWzxNruu3JYZZ5v5nU1W2Cmxwl4+n2a7pWJuq1SbG6+pbAinvzQ3oSY3fWpN5ck1",
  "PWnFwomzZ+kvb3hVNbjQ3N/YUPFuSqozL3cL7xbEtq4pW9c7uRtraZlVucltTRiWqRo6KykflHoby+ygPCGxYjUahlCdmjaas2+Y",
  "VW43bcMUo1m60eCmY1imM61NA1tsKqVbilJgqyxb2GZrmUwmLbNPWpopjHteU4dL7xQwtEGukJLcvpRkqWyYmn3s9axqc6di2VxK",
  "p2XmJTgVrc5ZUcnmR4vrZ7/jVq9blVaDm0KtWC1zPLByp1en5R7yinrIbWes8TKrWY5QHVNrOjVrJG7dfq/PhhMrK7QdGzjC9oWj",
  "Vixz36iOrs8OHQ7SaLaUOhg+2A7T7FaudG1nr8SKO7dy281oOPH667QdH6lNtyqOcW88ITqtvk6+NPUwd+55x3n6YSSckCTa/vFI",
  "jYZ+NLQSmVaToR9JKYdXDV1mgtsNmTWrpiUP1jaYnR7Z44/D4UQ6PWGPNaENr4Wn7qsmtOk7Wq5blQN/X9srM+HEuXORTy8OV9Zb",
  "6NTw01yxtJfND40Z+8Jhe7u5wntsXzhvpAQ/Eu75aA4smGLDb5Uj9VJU27pr6BuSoUsyE9YBN417fENqWrbgNmuZRsXS+ZVVZvOG",
  "dchV3dAqtiGMisPWpHT7lVP+8GYNtLemObX+0syE4c1NnxIOVlSuKkWlsKXs+hu742BaZrXhQa9zHta5WRW1VC29cXkt3RsIpWA4",
  "sbhIf5HuN8qPoBMab8z0cbapidrIYDLQuO4576Tc7dJyb47Q+dGEc9wRmi1UL74TcrmpT83z31k+FnzKG6dkuf0+Opw4ptFscjE+",
  "apvjW7Nt5Wp2L19ikiR3wj2wE2/3m+yOw/1Gvt1tUlpme4Xc+3uKFyB5IDy9nroYmkm8u0iJl+p8UjcEV7WWsLx11e8eddV/PfVp",
  "g7rnBv253629+PcWAkOdO9w//q6NnnblSRNV97xwD9Kxmao70HdmPq93BJ845fg57lyTK2wrHyjbkiwpN26WbkuytHs9d/Omsq0W",
  "le3sVsnL6iYpxeJO0ZuDLNuoGqZWV+8apm7dnTp9OFbLrnD1Y2d8+nCne3fwmZhpW3edCRndzlkNzCSUc9M6pxdedbW3GCSEREjn",
  "Ap8uLJKFRfxXEwAAAAAA4P/SE53OL99pL5Gl6GfhdvZM07bK/FJDL78kp6atvXFlvfJf6lyQ30/6t6t3a1pyPam9pKScdG8d+G96",
  "2YYn5WTnvsI1zakl15Pf0Z4k5WT38junJ9fNVr3eT9kyhHfD20muf3RHTmqOw0WR73urD+4nxXGTd98iDFEfXrlq1XXeK1Jo1U4p",
  "wmhwR2iNZnI9uZZZu7KSWV3JrJYymXXv58Pkg4/uuA/5afxrEv8ahzwAAAAAAADASRILLke7t3O85//xpyT+FHEBAAAAAAAA+D5Y",
  "ozGyHIlEI/TCheXuBX7M/5qLtzqw6P3DGrr//P85iT9H/AAAAAAAAABOkLnQcmTk+f8zEn+GwAAAAAAAAAB8D12gQZIP/+13R6En",
  "D39w/uJXm+a5F/88ffzHfOXXj1772Z8zv/qh9OKFe/0fjH9J4n+P/yP+JYIGAAAAAAAA8L/jtc8eP378mAbJh4SQV2cy3gf7aSBA",
  "Aw2dzlAapKe8B/w0EqQ0EJqNztAgeYUGAvHZIHnVLYFS6v5S//P/35L4t4gqAAAAAAAAwMlzKhSdowH/8//fkPg3iAgAAAAAAADA",
  "ybv8p0FyOhDA3/8DAAAAAAAAOJliwSV6yG3HsMyQ//y/TuJ1xAUAAAAAAADgu9A+Q+fpxsadJXo5HI0ungl439GvcnPi60F57EV7",
  "SfvNFcEdESkbpmYfq4Yp3lRt7lQsm7/71wfi94SQw8yl1Utv3X8wj+//AwAAAAAAAJxgIRokC+/41//PSfw5IgIAAAAAAABwgsRo",
  "kPzoD7cenX2U+e1v/g1r/yaCANAAAA==",
].join("");
