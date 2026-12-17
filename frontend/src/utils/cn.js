// Joins class names, dropping falsy entries so conditions stay flat.
export const cn = (...classes) => classes.filter(Boolean).join(' ');
