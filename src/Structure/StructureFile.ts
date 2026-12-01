/**
 * A control in the structure file (LoxAPP3.json), only the fields used by the client are typed
 */
interface StructureFileControl {
  name: string;
  type: string;
  uuidAction: string;
  /** UUID of the room the control is in */
  room?: string;
  /** UUID of the category the control is in */
  cat?: string;
  /** state names mapped to their UUIDs */
  states?: Record<string, unknown>;
  subControls?: Record<string, StructureFileControl>;
  /** Type specific settings of the control, e.g. `min` and `max` of a `Slider`. Not all controls have it, and its fields vary even between controls of the same type. */
  details?: Record<string, unknown>;
  [key: string]: unknown;
}

interface StructureFileRoom {
  name: string;
  [key: string]: unknown;
}

interface StructureFileCategory {
  name: string;
  type?: string;
  [key: string]: unknown;
}

interface StructureFileMsInfo {
  serialNr?: string;
  localUrl?: string;
  [key: string]: unknown;
}

/**
 * The structure file (LoxAPP3.json) as documented in "Structure File", only the fields used by the client are typed
 */
interface StructureFile {
  lastModified?: string;
  msInfo?: StructureFileMsInfo;
  rooms?: Record<string, StructureFileRoom>;
  cats?: Record<string, StructureFileCategory>;
  controls?: Record<string, StructureFileControl>;
  [key: string]: unknown;
}

export type { StructureFile, StructureFileCategory, StructureFileControl, StructureFileMsInfo, StructureFileRoom };
