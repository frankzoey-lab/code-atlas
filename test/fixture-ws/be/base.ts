export abstract class MethodsOnly {
  private static source = 1;
  save(): void {}
}

export class Columns {
  createdAt!: string;
}

export const Mixin = <T>(c: T) => c;
