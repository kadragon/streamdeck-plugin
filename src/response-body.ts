/** Reads a response body as text, or gives `undefined` when it is larger than `maxBytes` after decompression. */
export async function readText(body: AsyncIterable<Uint8Array> | null, maxBytes: number): Promise<string | undefined> {
	const chunks: Uint8Array[] = [];
	let size = 0;
	// Leaving the loop early cancels the rest of the download.
	for await (const chunk of body ?? []) {
		size += chunk.byteLength;
		if (size > maxBytes) {
			return undefined;
		}
		chunks.push(chunk);
	}
	return Buffer.concat(chunks).toString("utf8");
}
