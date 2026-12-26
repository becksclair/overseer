const endings = {
  image: "avif|bmp|gif|ico|jpe?g|png|svg|webp",
  audio: "aac|aiff?|flac|m4a|midi?|mp3|oga|ogg|opus|wav",
  video: "m4v|mov|mp4|ogv|webm",
};

/** What a web address has to contain, in the form of a regular expression, to lead to media. */
export const MEDIA_ENDING = String.raw`\.(?:${Object.values(endings).join("|")})`;

/** Which player or picture the chat shows for a web address, if it does not show a link. */
export function mediaKind(address: string): keyof typeof endings | undefined {
  if (!/^https:\/\//i.test(address)) return;
  const path = address.split(/[?#]/, 1)[0]!;
  for (const [kind, ending] of Object.entries(endings))
    if (new RegExp(String.raw`\.(?:${ending})$`, "i").test(path))
      return kind as keyof typeof endings;
}
