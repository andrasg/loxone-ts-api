import UUID from '../WebSocketMessages/UUID.js';
import Category from './Category.js';
import Control from './Control.js';
import DimmerControl from './Controls/DimmerControl.js';
import SwitchControl from './Controls/SwitchControl.js';
import Room from './Room.js';
import State from './State.js';
import type { StructureFile, StructureFileControl } from './StructureFile.js';

interface LoxoneFindResult {
  controls: Control[];
  states: State[];
}

/** The fields of a control that find() searches */
interface ControlDescription {
  category: string;
  room: string;
  control: string;
}

// name of the room of controls without a room
const NO_ROOM = '<N/A>';

// classes of the control types with typed states and commands, other types are parsed as Control
const controlClasses: ReadonlyMap<string, typeof Control> = new Map<string, typeof Control>([
  [SwitchControl.controlType, SwitchControl],
  [DimmerControl.controlType, DimmerControl],
]);

/**
 * The rooms, categories, controls and states of a parsed structure file. The maps are kept when a structure file is
 * loaded again, they are cleared and refilled.
 */
class LoxoneStructure {
  readonly rooms = new Map<string, Room>();
  readonly categories = new Map<string, Category>();
  readonly controls = new Map<string, Control>();
  readonly states = new Map<string, State>();
  // all states by UUID, controls can share a state, e.g. the min, max and step of the dimmers of a LightControllerV2
  private readonly sharedStates = new Map<string, State[]>();
  private loaded = false;

  constructor() {
    this.clear();
  }

  get isLoaded(): boolean {
    return this.loaded;
  }

  /**
   * Replaces the contents with the parsed structure file
   * @param {StructureFile} file the structure file
   * @throws {Error} if a control refers to an unknown room, the previous contents are cleared then
   */
  load(file: StructureFile): void {
    this.clear();
    try {
      for (const [uuid, room] of Object.entries(file.rooms ?? {})) {
        this.rooms.set(uuid, new Room(UUID.fromString(uuid), room.name));
      }
      for (const [uuid, category] of Object.entries(file.cats ?? {})) {
        this.categories.set(uuid, new Category(uuid, category.name, category.type));
      }
      for (const [uuid, section] of Object.entries(file.controls ?? {})) {
        if (!section.type || section.type === 'SystemScheme') continue;
        const room = this.rooms.get(section.room ?? UUID.empty.stringValue);
        if (!room) throw new Error(`Could not find room with UUID ${section.room}`);
        this.addControl(uuid, section, room);
      }
    } catch (error: unknown) {
      this.clear();
      throw error;
    }
    this.loaded = true;
  }

  /**
   * Gets the category of a control, subcontrols without their own category are in the category of their parent
   * @param {Control} control the control
   * @returns {Category | undefined} the category, if any
   */
  categoryOf(control: Control): Category | undefined {
    const uuid = control.structureSection.cat;
    if (typeof uuid === 'string') return this.categories.get(uuid);
    return control.parent ? this.categoryOf(control.parent) : undefined;
  }

  /**
   * Describes a control by the fields find() searches
   * @param {Control} control the control
   * @returns {ControlDescription} the category and room names, and the control path, e.g. "Parent/Subcontrol"
   */
  describe(control: Control): ControlDescription {
    return {
      category: this.categoryOf(control)?.name ?? '',
      room: control.room.name,
      control: control.path.join('/'),
    };
  }

  /**
   * Finds controls and states by a case-insensitive substring of their category, room, control or state name
   * @param {string} searchString the substring, "" and "*" match everything
   * @returns {LoxoneFindResult} the matching controls and states
   */
  find(searchString: string): LoxoneFindResult {
    const query = searchString.toLowerCase();
    const matchAll = query === '' || query === '*';
    const matches = (fields: string[]): boolean => matchAll || fields.some((field) => field.toLowerCase().includes(query));
    return {
      controls: [...this.controls.values()].filter((control) => matches(Object.values(this.describe(control)))),
      states: [...this.states.values()].filter((state) => matches([...Object.values(this.describe(state.parentControl)), state.name])),
    };
  }

  /**
   * Gets every state with the UUID. Controls can share a state, e.g. the min, max and step of the dimmers of a
   * LightControllerV2, while states holds the last one parsed
   * @param {string} uuid the UUID of the state
   * @returns {State[]} the states, empty if the UUID is unknown
   */
  statesWithUuid(uuid: string): State[] {
    return this.sharedStates.get(uuid) ?? [];
  }

  private clear(): void {
    this.rooms.clear();
    this.categories.clear();
    this.controls.clear();
    this.states.clear();
    this.sharedStates.clear();
    this.rooms.set(UUID.empty.stringValue, new Room(UUID.empty, NO_ROOM));
    this.loaded = false;
  }

  // adds the control with its states and subcontrols, which are in the room of their parent
  private addControl(uuid: string, section: StructureFileControl, room: Room, parent?: Control): void {
    const ControlClass = controlClasses.get(section.type) ?? Control;
    const control = new ControlClass(uuid, section, room, parent);
    this.controls.set(uuid, control);
    for (const [name, stateUuid] of Object.entries(section.states ?? {})) {
      if (typeof stateUuid !== 'string') continue;
      const state = new State(UUID.fromString(stateUuid), name, control);
      this.states.set(stateUuid, state);
      this.sharedStates.set(stateUuid, [...this.statesWithUuid(stateUuid), state]);
      control.addState(state);
    }
    for (const [subControlUuid, subControlSection] of Object.entries(section.subControls ?? {})) {
      this.addControl(subControlUuid, subControlSection, room, control);
    }
  }
}

export default LoxoneStructure;
export type { ControlDescription, LoxoneFindResult };
