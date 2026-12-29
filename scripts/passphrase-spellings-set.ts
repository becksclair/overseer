/** Invented passphrases, what a transcript can make of them, and what has to stay shut. */
export type PassphraseCase = {
  group: "tuning" | "held" | "fresh";
  language: "en" | "es";
  passphrase: string;
  /** The same words in another spelling. */
  same: readonly string[];
  /** Other words, however close. */
  other: readonly string[];
};

type Row = readonly [passphrase: string, same: readonly string[], other: readonly string[]];

const EN_TUNING: readonly Row[] = [
  [
    "grey harbour",
    ["gray harbor", "gray harbour", "greyharbour"],
    ["great harbour", "grey harbours", "harbour grey"],
  ],
  [
    "forty two lanterns",
    ["42 lanterns", "forty-two lanterns"],
    ["43 lanterns", "24 lanterns", "forty lanterns", "40 lanterns", "42 lantern"],
  ],
  ["four two seven one", ["4271", "4 2 7 1", "42 71"], ["4217", "427", "42710", "4 2 7"]],
  [
    "blackbird over the theatre",
    ["black bird over the theater", "black-bird over the theatre"],
    ["blackbirds over the theatre", "blackbird over theatre", "bluebird over the theatre"],
  ],
  [
    "the third knight",
    ["the 3rd knight"],
    ["the third night", "the 3 knight", "the 3rd night", "the 23rd knight"],
  ],
  [
    "copper kettle 1984",
    [
      "copper kettle nineteen eighty four",
      "copper kettle nineteen eighty-four",
      "copper kettle one nine eight four",
    ],
    [
      "copper kettle 1948",
      "copper kettle 84",
      "copper kettle nineteen forty eight",
      "copper kettle 984",
    ],
  ],
  [
    "whisky on the plough",
    ["whiskey on the plow", "whisky on the plow"],
    ["whisky on the plate", "whisky on a plough"],
  ],
  ["sea of marble", ["Sea of marble"], ["see of marble", "sea of marbles", "C of marble"]],
  [
    "two thousand pilots",
    ["2000 pilots", "2,000 pilots"],
    ["200 pilots", "1000 pilots", "2 pilots", "two thousand pilot", "to thousand pilots"],
  ],
  [
    "my favourite colour is velvet",
    ["my favorite color is velvet", "my favourite color is velvet"],
    [
      "my favourite collar is velvet",
      "favourite colour is velvet",
      "my favourite colour was velvet",
    ],
  ],
  [
    "seventeen paper boats",
    ["17 paper boats", "17 paperboats"],
    ["70 paper boats", "seventy paper boats", "17 paper goats", "17 boats"],
  ],
  [
    "rock and roll pyjamas",
    ["rock and roll pajamas"],
    ["rock roll pyjamas", "rock and role pyjamas", "rock and roll"],
  ],
  ["quiet orchard", ["Quiet, orchard"], ["quite orchard", "quiet orchards", "orchard quiet"]],
  [
    "one hundred and five steps",
    ["105 steps", "one hundred five steps"],
    ["150 steps", "100 steps", "115 steps", "one hundred and fifty steps"],
  ],
  [
    "moonlight at half past nine",
    ["moon light at half past nine", "moonlight at half past 9"],
    ["moonlight at half past five", "moonlight at nine", "moonlight at half past 90"],
  ],
  [
    "Sarah's silver aeroplane",
    ["Sarahs silver airplane", "Sarah’s silver airplane"],
    ["Sarah's silver plane", "Sarah's gold aeroplane", "silver aeroplane"],
  ],
];
const EN_HELD: readonly Row[] = [
  [
    "jewellery in the catalogue",
    ["jewelry in the catalog", "jewellery in the catalog"],
    ["jewels in the catalogue", "jewellery in the category"],
  ],
  [
    "ninety nine balloons",
    ["99 balloons", "ninety-nine balloons"],
    ["19 balloons", "999 balloons", "nineteen balloons", "99 balloon"],
  ],
  [
    "eight one five zero",
    ["8150", "8 1 5 0", "81 50"],
    ["8105", "815", "8 1 5", "eighty one fifty five"],
  ],
  [
    "snowman beside the fireplace",
    ["snow man beside the fire place"],
    ["snowmen beside the fireplace", "snowman besides the fireplace", "snowman beside the fire"],
  ],
  [
    "the twenty first marble",
    ["the 21st marble", "the twenty-first marble"],
    ["the 20th marble", "the 21 marbles", "the first marble", "the twenty second marble"],
  ],
  [
    "pilot 2047",
    [
      "pilot twenty forty seven",
      "pilot two thousand forty seven",
      "pilot two thousand and forty seven",
      "pilot two zero four seven",
      "pilot 2,047",
    ],
    ["pilot 2074", "pilot 247", "pilot twenty forty", "pilot 20047"],
  ],
  [
    "grey tyre centre",
    ["gray tire center", "grey tire centre"],
    ["grey tired centre", "great tyre centre", "grey tyre"],
  ],
  ["the flour mill", ["the flourmill"], ["the flower mill", "the flour mills", "a flour mill"]],
  [
    "fifteen hundred violins",
    ["1500 violins", "1,500 violins"],
    ["1005 violins", "15 violins", "150 violins", "5000 violins"],
  ],
  [
    "my neighbour's moustache",
    ["my neighbor's mustache", "my neighbors mustache"],
    ["my neighbour's mistake", "neighbour's moustache", "my labour's moustache"],
  ],
  [
    "thirteen sleepy foxes",
    ["13 sleepy foxes"],
    ["30 sleepy foxes", "thirty sleepy foxes", "13 sleepy fox", "13 sleeping foxes"],
  ],
  ["salt and yoghurt", ["salt and yogurt"], ["salt yoghurt", "salted yoghurt", "salt and pepper"]],
  ["violet compass", ["Violet Compass"], ["violent compass", "violet campus", "violets compass"]],
  [
    "three hundred and sixty stairs",
    ["360 stairs", "three hundred sixty stairs"],
    ["316 stairs", "306 stairs", "36 stairs", "three hundred and sixteen stairs", "360 stares"],
  ],
  [
    "seven o'clock rain",
    ["seven oclock rain", "7 o'clock rain", "seven o’clock rain"],
    ["eleven o'clock rain", "seven o'clock train", "seven rain", "7 o'clock reign"],
  ],
  [
    "Thomas ate 12 doughnuts",
    ["Thomas ate twelve donuts", "Thomas ate 12 donuts", "Thomas ate twelve doughnuts"],
    ["Thomas ate 20 doughnuts", "Thomas eight 12 doughnuts", "Thomas ate 12 dough"],
  ],
];
const ES_TUNING: readonly Row[] = [
  ["café mañana", ["cafe manana", "Café, mañana"], ["café mañanas", "mañana café", "café hoy"]],
  [
    "cuarenta y dos faroles",
    ["42 faroles", "cuarentaidós faroles"],
    ["43 faroles", "24 faroles", "cuarenta faroles", "cuarenta dos faroles", "42 farolas"],
  ],
  [
    "siete tres nueve uno",
    ["7391", "7 3 9 1", "73 91"],
    ["7319", "739", "7 3 9", "siete tres nueve dos"],
  ],
  [
    "el tercer caballo",
    ["el 3er caballo", "el 3.er caballo"],
    ["el tercero caballo rojo", "el 13 caballo", "el tercer cabello", "el primer caballo"],
  ],
  [
    "la vaca del telesilla",
    ["la vaca del tele silla"],
    ["la baca del telesilla", "las vacas del telesilla", "la vaca de la silla"],
  ],
  [
    "psicología del septiembre",
    ["sicología del setiembre", "psicologia del septiembre"],
    ["psicólogo del septiembre", "psicología de septiembre", "psicología del noviembre"],
  ],
  [
    "tormenta 1987",
    [
      "tormenta mil novecientos ochenta y siete",
      "tormenta uno nueve ocho siete",
      "tormenta diecinueve ochenta y siete",
    ],
    ["tormenta 1978", "tormenta 87", "tormenta mil novecientos setenta y ocho", "tormenta 987"],
  ],
  [
    "veintiuna estrellas",
    ["21 estrellas", "veinte y una estrellas"],
    ["20 estrellas", "31 estrellas", "una estrella", "veinte estrellas"],
  ],
  [
    "dos mil gaviotas",
    ["2000 gaviotas", "2.000 gaviotas"],
    ["200 gaviotas", "12000 gaviotas", "doce mil gaviotas", "dos gaviotas"],
  ],
  [
    "el tubo de cobre",
    ["El tubo de cobre"],
    ["él tuvo de cobre", "el tubo del cobre", "el tubo cobre"],
  ],
  [
    "quince barcos de papel",
    ["15 barcos de papel"],
    ["50 barcos de papel", "quince barcos papel", "15 barcas de papel", "cinco barcos de papel"],
  ],
  [
    "ciento cinco peldaños",
    ["105 peldaños", "105 peldanos"],
    ["150 peldaños", "115 peldaños", "ciento cincuenta peldaños", "100 peldaños"],
  ],
  [
    "whisky en el quiosco",
    ["güisqui en el kiosco", "whisky en el kiosco"],
    ["whisky en el casco", "whisky en quiosco"],
  ],
  [
    "portaaviones de cristal",
    ["portaviones de cristal", "porta aviones de cristal"],
    ["avión de cristal", "portaaviones cristal"],
  ],
  [
    "a las ocho y media llueve",
    ["a las 8 y media llueve"],
    ["a las ocho llueve", "a las ocho y cuarto llueve", "a las 18 y media llueve"],
  ],
  [
    "sesenta y seis ranas",
    ["66 ranas", "sesentaiséis ranas"],
    ["76 ranas", "67 ranas", "setenta y seis ranas", "seis ranas"],
  ],
];
const ES_HELD: readonly Row[] = [
  [
    "jardín pequeño",
    ["jardin pequeno", "Jardín, pequeño"],
    ["jardín pequeña", "jardinero pequeño", "pequeño jardín"],
  ],
  [
    "treinta y ocho violines",
    ["38 violines", "treintaiocho violines"],
    ["28 violines", "83 violines", "treinta violines", "48 violines"],
  ],
  [
    "cinco cero dos ocho",
    ["5028", "5 0 2 8", "50 28"],
    ["5082", "528", "5 0 2", "cincuenta y dos ocho"],
  ],
  [
    "el quinto molino",
    ["el 5º molino", "el 5.º molino"],
    ["el 15 molino", "el 5 molino", "el cuarto molino", "el quinto molinero"],
  ],
  [
    "la hola del marinero",
    ["La hola del marinero"],
    ["la ola del marinero", "la hora del marinero", "la hola de marinero"],
  ],
  [
    "sustancia oscura",
    ["substancia obscura", "sustancia obscura"],
    ["instancia oscura", "sustancias oscuras", "sustancia"],
  ],
  [
    "faro 2036",
    [
      "faro dos mil treinta y seis",
      "faro veinte treinta y seis",
      "faro dos cero tres seis",
      "faro 2.036",
    ],
    ["faro 2063", "faro 236", "faro dos mil sesenta y tres", "faro 36"],
  ],
  [
    "veintitrés limones",
    ["23 limones", "veinte y tres limones", "veintitres limones"],
    ["33 limones", "13 limones", "veinte limones", "23 melones"],
  ],
  [
    "mil quinientos relojes",
    ["1500 relojes", "1.500 relojes"],
    ["1005 relojes", "500 relojes", "15 relojes", "cinco mil relojes"],
  ],
  [
    "el hierro no vuela",
    ["el hierro no vuela"],
    ["el yerro no vuela", "el hierro vuela", "el hierro no vuelve"],
  ],
  [
    "trece gatos despiertos",
    ["13 gatos despiertos"],
    [
      "3 gatos despiertos",
      "30 gatos despiertos",
      "trece patos despiertos",
      "tres gatos despiertos",
    ],
  ],
  [
    "ciento diez campanas",
    ["110 campanas"],
    ["100 campanas", "111 campanas", "ciento doce campanas", "10 campanas"],
  ],
  [
    "un zigzag en la harmonía",
    ["un zig zag en la armonía", "un zigzag en la armonia"],
    ["un zigzag en la agonía", "zigzag en la harmonía"],
  ],
  [
    "girasol de medianoche",
    ["gira sol de media noche", "girasol de media noche"],
    ["girasoles de medianoche", "girasol de mediodía", "girasol medianoche"],
  ],
  [
    "quiero doce churros",
    ["quiero 12 churros"],
    ["quiero dos churros", "quiero 2 churros", "quiero 12 chorros", "quiero 12"],
  ],
  [
    "la abuela tiene 90 años",
    ["la abuela tiene noventa años", "la abuela tiene noventa anos"],
    [
      "la abuela tiene 80 años",
      "la abuela tiene 19 años",
      "la abuela tenía 90 años",
      "la abuela tiene setenta años",
    ],
  ],
];

/** First run on the finished speller, so that nothing about it was chosen by them. */
const EN_FRESH: readonly Row[] = [
  [
    "defence of the harbor",
    ["defense of the harbour", "defense of the harbor"],
    ["defiance of the harbor", "defence of a harbor", "the fence of the harbor"],
  ],
  [
    "eleven cheques",
    ["11 cheques", "eleven checks", "11 checks"],
    ["7 cheques", "seven cheques", "111 checks", "eleven chicks"],
  ],
  [
    "wooly mammoth 73",
    ["woolly mammoth seventy three", "woolly mammoth 73", "wooly mammoth seventy-three"],
    ["woolly mammoth 37", "wooly mammoth 70", "wool mammoth 73"],
  ],
  ["six oh nine two", ["6092", "6 0 9 2", "60 92"], ["6029", "692", "sixty nine two"]],
  [
    "the fifth storey",
    ["the 5th storey", "the fifth story"],
    ["the fifteenth storey", "the 15th storey", "the 5 storey", "the first storey"],
  ],
  [
    "marvellous dialogue",
    ["marvelous dialogue", "marvelous dialog"],
    ["marvellous dialect", "marvel dialogue"],
  ],
  [
    "two hundred and twelve pears",
    ["212 pears", "two hundred twelve pears"],
    ["220 pears", "221 pears", "212 pairs", "two hundred pears"],
  ],
  [
    "lighthouse keeper",
    ["light house keeper", "light-house keeper"],
    ["light housekeeper's", "lighthouse keepers", "lighthouse sleeper"],
  ],
];
const ES_FRESH: readonly Row[] = [
  [
    "cincuenta y cuatro cometas",
    ["54 cometas"],
    ["64 cometas", "45 cometas", "cincuenta cometas", "54 comidas"],
  ],
  ["nueve uno uno seis", ["9116", "9 1 1 6", "91 16"], ["9161", "916", "nueve uno seis"]],
  [
    "el séptimo faro",
    ["el 7º faro", "el 7.º faro", "el séptimo faro"],
    ["el 17º faro", "el 7 faro", "el sexto faro", "el séptimo foro"],
  ],
  [
    "olas en Méjico",
    ["olas en México", "olas en mexico"],
    ["holas en Méjico", "olas de Méjico", "olas en médico"],
  ],
  [
    "mil doscientos remos",
    ["1200 remos", "1.200 remos"],
    ["1002 remos", "200 remos", "12 remos", "dos mil remos"],
  ],
  [
    "paraguas 58",
    ["paraguas cincuenta y ocho"],
    ["paraguas 85", "paraguas 50", "paraguas cincuenta"],
  ],
  [
    "veintisiete puentes rojos",
    ["27 puentes rojos", "veinte y siete puentes rojos"],
    ["37 puentes rojos", "72 puentes rojos", "27 fuentes rojas", "siete puentes rojos"],
  ],
  [
    "la zebra dormida",
    ["la cebra dormida"],
    ["la hebra dormida", "la cebra dormía", "las cebras dormidas"],
  ],
];

const cases = (
  group: PassphraseCase["group"],
  language: PassphraseCase["language"],
  rows: readonly Row[],
) =>
  rows.map(([passphrase, same, other]): PassphraseCase => ({
    group,
    language,
    passphrase,
    same,
    other,
  }));

export const PASSPHRASE_CASES: readonly PassphraseCase[] = [
  ...cases("tuning", "en", EN_TUNING),
  ...cases("tuning", "es", ES_TUNING),
  ...cases("held", "en", EN_HELD),
  ...cases("held", "es", ES_HELD),
  ...cases("fresh", "en", EN_FRESH),
  ...cases("fresh", "es", ES_FRESH),
];
