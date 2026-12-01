import LoxoneValueEvent from '../Events/LoxoneValueEvent.js';
import ControlCommand from './ControlCommand.js';
import type Room from './Room.js';
import type State from './State.js';
import type { StructureFileControl } from './StructureFile.js';

class Control {
  uuid: string;
  name: string;
  room: Room;
  parent: Control | undefined;
  structureSection: StructureFileControl;
  type: string;
  uuidAction: string;
  states: Set<State> = new Set<State>();
  statesByName: Map<string, State> = new Map<string, State>();
  statesByUuid: Map<string, State> = new Map<string, State>();

  constructor(uuid: string, structureSection: StructureFileControl, room: Room, parent?: Control) {
    this.uuid = uuid;
    this.structureSection = structureSection;
    this.name = structureSection.name;
    this.type = structureSection.type;
    this.uuidAction = structureSection.uuidAction;

    this.parent = parent;
    this.room = room;
  }

  /**
   * The names of the parent controls and the control, e.g. "Parent/Subcontrol"
   * @returns {string[]} the names, starting with the outermost parent
   */
  get path(): string[] {
    return this.parent ? [...this.parent.path, this.name] : [this.name];
  }

  addState(state: State): void {
    this.states.add(state);
    this.statesByName.set(state.name, state);
    this.statesByUuid.set(state.uuid.stringValue, state);
  }

  /**
   * The value of the latest event of a state of the control
   * @param {string} stateName the name of the state, e.g. "active"
   * @returns {number | undefined} undefined until a value event is received, or if maintainLatestEvents is disabled
   */
  protected latestValue(stateName: string): number | undefined {
    const event = this.statesByName.get(stateName)?.latestEvent;
    return event instanceof LoxoneValueEvent ? event.value : undefined;
  }

  /**
   * Creates a command for the control, to be sent with LoxoneClient.control()
   * @param {string} command the command, see the Loxone Structure File documentation for the commands of each type
   * @returns {ControlCommand} the command for the uuidAction of the control
   */
  command(command: string): ControlCommand {
    return new ControlCommand(this.uuidAction, command);
  }
}

export default Control;
