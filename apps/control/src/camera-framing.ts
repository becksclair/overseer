import { defineLocaleCatalog, forLocale, type VoiceLocale } from "@overseer/protocol";
import type { CameraReport, PhotoFraming } from "./photo-wire.ts";

/** She needs time to finish, and they need time to do what she said. */
const BETWEEN_CUES_MS = 4_000;
/** Somebody is still not whole in the picture, and nothing has changed about it. */
const SAME_AGAIN_MS = 10_000;
const MOVED = 0.06;
const GREW = 1.15;
const LEANED = 2;

const NOTES = defineLocaleCatalog<{
  readonly framing: (now: string, isFirst: boolean) => string;
  readonly countdown: (seconds: number) => string;
  readonly taken: (shots: number) => string;
}>({
  en: {
    framing: (now, isFirst) =>
      isFirst
        ? `A photo is being set up with this camera. The phone measures the picture as it would be taken now, and tells you again when it changes. Whoever is in it may not see the screen, and then your voice is their only guide. x and y are the middle of a face, from 0 at the left and top of the picture to 1 at its right and bottom, and faceHeight is its part of the height. People who face the camera have the left of the picture on their right. cutOff names the edges where a head leaves the picture. leanDegrees is how far the picture leans clockwise, lensPitchDegrees how far the lens looks up. Light goes from 0 to 1. What it cannot measure you see yourself. Faces look most like themselves from about two metres, with the zoom at 2 or 3 to fill the picture, since up close the lens makes them wider than they are. The operator can change the zoom. Where there is no room for that, or someone holds the phone, make the best of it. Now: ${now}`
        : `The picture now: ${now}`,
    countdown: (seconds) =>
      `The phone is counting down by itself now, with sounds, and takes the photo in ${seconds} s.`,
    taken: (shots) =>
      `The phone has just taken the photo, ${shots} ${shots === 1 ? "picture" : "in a row"}. They can move again. The result comes in a moment.`,
  },
  "es-ES": {
    framing: (now, isFirst) =>
      isFirst
        ? `Se está preparando una foto con esta cámara. El teléfono mide la imagen tal como saldría ahora y te avisa otra vez cuando cambia. Quien sale en ella quizá no ve la pantalla, y entonces tu voz es su única guía. x e y son el centro de una cara, de 0 a la izquierda y arriba de la imagen a 1 a la derecha y abajo, y faceHeight es la parte de la altura que ocupa. Quien mira a la cámara tiene la izquierda de la imagen a su derecha. cutOff nombra los bordes por los que una cabeza se sale. leanDegrees (inclinación) es cuánto se ladea la imagen en el sentido del reloj, y lensPitchDegrees cuánto mira el objetivo hacia arriba. La luz va de 0 a 1. Lo que no puede medir lo ves tú. Las caras salen más naturales a unos dos metros, con el zoom a 2 o 3 para llenar la imagen, porque de cerca el objetivo las ensancha. El operador puede cambiar el zoom. Si no hay sitio para eso, o alguien sostiene el teléfono en la mano, saca el mejor partido de lo que hay. Ahora: ${now}`
        : `La imagen ahora: ${now}`,
    countdown: (seconds) =>
      `El teléfono ya hace la cuenta atrás por sí mismo, con sonidos, y saca la foto en ${seconds} s.`,
    taken: (shots) =>
      `El teléfono acaba de sacar la foto, ${shots} ${shots === 1 ? "imagen" : "seguidas"}. Ya pueden moverse. El resultado llega en un momento.`,
  },
  "it-IT": {
    framing: (now, isFirst) =>
      isFirst
        ? `Si sta preparando una foto con questa fotocamera. Il telefono misura l’immagine come verrebbe adesso e te lo ridice quando cambia. Chi è nella foto forse non vede lo schermo, e allora la tua voce è la sua unica guida. x e y sono il centro di un viso, da 0 a sinistra e in alto nell’immagine a 1 a destra e in basso, e faceHeight è la parte dell’altezza che occupa. Chi guarda verso la fotocamera ha la sinistra dell’immagine alla propria destra. cutOff indica i bordi da cui una testa esce. leanDegrees è quanto l’immagine pende in senso orario, lensPitchDegrees quanto l’obiettivo guarda in alto. La luce va da 0 a 1. Ciò che non può misurare lo vedi tu. I visi vengono più naturali da circa due metri, con lo zoom a 2 o 3 per riempire l’immagine, perché da vicino l’obiettivo li allarga. L’operatore può cambiare lo zoom. Se non c’è spazio, o qualcuno tiene il telefono in mano, ricava il meglio da quello che c’è. Adesso: ${now}`
        : `L’immagine adesso: ${now}`,
    countdown: (seconds) =>
      `Ora il telefono fa da solo il conto alla rovescia, con dei suoni, e scatta fra ${seconds} s.`,
    taken: (shots) =>
      `Il telefono ha appena scattato, ${shots} ${shots === 1 ? "immagine" : "di fila"}. Possono muoversi di nuovo. Il risultato arriva tra un attimo.`,
  },
});

const isWhole = ({ faces }: PhotoFraming) =>
  faces.length > 0 && faces.every(({ cutOff }) => !cutOff?.length);

/** More than a phone on a table and people who try to stand still do by themselves. */
function differs(now: PhotoFraming, then: PhotoFraming) {
  return (
    now.camera !== then.camera ||
    now.zoom !== then.zoom ||
    now.picture !== then.picture ||
    now.faces.length !== then.faces.length ||
    Math.abs((now.leanDegrees ?? 0) - (then.leanDegrees ?? 0)) > LEANED ||
    now.faces.some((face, index) => {
      const before = then.faces[index]!;
      const grew = face.faceHeight / before.faceHeight;
      return (
        Math.hypot(face.x - before.x, face.y - before.y) > MOVED ||
        grew > GREW ||
        grew < 1 / GREW ||
        `${face.cutOff ?? ""}` !== `${before.cutOff ?? ""}`
      );
    })
  );
}

type Setup = {
  /** The latest request, by its `upload`. */
  asked: string;
  isExplained: boolean;
  heard?: string;
  cuedAt: number;
  cued?: PhotoFraming;
};

/**
 * Tells the voice how people stand while a photo is set up. It hears everything silently. Now and
 * then, in a pause and if there is something new, it is also given the floor, because nobody else
 * speaks while they wait for directions. What it says is its own choice.
 */
export class PhotoFramingNotes {
  readonly #setups = new Map<string, Setup>();

  constructor(
    private readonly options: {
      /** `mayCue` lets her speak on it if nobody is speaking. False if it did not go out. */
      note: (sessionId: string, text: string, mayCue: boolean) => "cued" | "noted" | false;
      locale: (sessionId: string) => VoiceLocale | undefined;
      now?: () => number;
    },
  ) {}

  /**
   * From here on a photo is wanted, until what this returns is called or the photo is taken. Neither
   * ends anything once a newer request has taken over.
   */
  expect(sessionId: string, asked: string): () => void {
    const setup = this.#setups.get(sessionId);
    if (setup) setup.asked = asked;
    else this.#setups.set(sessionId, { asked, isExplained: false, cuedAt: -Infinity });
    return () => this.#over(sessionId, asked);
  }

  #over(sessionId: string, asked: string) {
    if (this.#setups.get(sessionId)?.asked === asked) this.#setups.delete(sessionId);
  }

  report(sessionId: string, { type, measured }: CameraReport) {
    const setup = this.#setups.get(sessionId);
    if (!setup) return;
    const texts = forLocale(NOTES, this.options.locale(sessionId));
    const tell = (text: string, mayCue: boolean) => this.options.note(sessionId, text, mayCue);
    if (type === "camera.countdown") return void tell(texts.countdown(measured.seconds), false);
    if (type === "camera.taken") {
      // People come to look at the screen now, which needs no directions. Unless they want another one:
      // then she only hears of it, and goes on with that.
      tell(texts.taken(measured.shots), setup.asked === measured.upload);
      return this.#over(sessionId, measured.upload);
    }

    const now = (this.options.now ?? Date.now)();
    const isNews = !setup.cued || differs(measured, setup.cued);
    const again = isNews ? BETWEEN_CUES_MS : isWhole(measured) ? Infinity : SAME_AGAIN_MS;
    const mayCue = now - setup.cuedAt >= again;
    const state = JSON.stringify(measured);
    if (!mayCue && state === setup.heard) return;
    const told = tell(texts.framing(state, !setup.isExplained), mayCue);
    if (!told) return;
    Object.assign(setup, { isExplained: true, heard: state });
    if (told === "cued") Object.assign(setup, { cuedAt: now, cued: measured });
  }
}
