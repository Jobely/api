import { StreamableFile } from '@nestjs/common';

export interface DownloadFile { name: string; type: string; content: Buffer }

/** Fichier créé à la demande, jamais conservé ; la route ajoute `Cache-Control: no-store`. */
export const download = ({ name, type, content }: DownloadFile) =>
  new StreamableFile(content, { type, disposition: `attachment; filename="${name}"`, length: content.length });
