import { randomInt } from 'crypto';
import { isStrongPassword } from '../auth/dto/auth.dto';

/** Sans caractères faciles à confondre (0/O, 1/l/I) : il est parfois recopié d'un écran à l'autre. */
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';

/** Aléatoire (environ 69 bits) et propre à chaque personne, sous la forme « Kx7m-Pq4t-Wd9r ». */
export function temporaryPassword(): string {
  for (;;) {
    const group = () => Array.from({ length: 4 }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');
    const password = `${group()}-${group()}-${group()}`;
    if (isStrongPassword(password)) return password;
  }
}
