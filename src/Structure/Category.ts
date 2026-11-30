class Category {
  readonly uuid: string;
  readonly name: string;
  readonly type: string | undefined;

  constructor(uuid: string, name: string, type?: string) {
    this.uuid = uuid;
    this.name = name;
    this.type = type;
  }
}

export default Category;
