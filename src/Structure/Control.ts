import { LoxoneError } from '../Errors/LoxoneError.js';
import type TextMessage from '../WebSocketMessages/TextMessage.js';
import type Room from './Room.js';
import type State from './State.js';
import type { StructureFileControl } from './StructureFile.js';

/** Sends a command to the control with the UUID, e.g. LoxoneClient.control() */
type ControlCommandSender = (uuidAction: string, command: string) => Promise<TextMessage>;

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
  private readonly commandSender: ControlCommandSender | undefined;

  constructor(uuid: string, structureSection: StructureFileControl, room: Room, parent?: Control, commandSender?: ControlCommandSender) {
    this.uuid = uuid;
    this.structureSection = structureSection;
    this.name = structureSection.name;
    this.type = structureSection.type;
    this.uuidAction = structureSection.uuidAction;

    this.parent = parent;
    this.room = room;
    this.commandSender = commandSender;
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
   * Sends a command to the control, e.g. "on", through the client that parsed the structure
   * @param {string} command the command, see the Loxone Structure File documentation for the commands of each type
   * @returns {Promise<TextMessage>} the response of the Miniserver
   * @throws {LoxoneError} if the structure was not parsed by a client, plus the errors of LoxoneClient.control()
   */
  async sendCommand(command: string): Promise<TextMessage> {
    if (!this.commandSender) throw new LoxoneError(`Cannot send '${command}' to ${this.path.join('/')}, the control was not parsed by a client`);
    return this.commandSender(this.uuidAction, command);
  }
}

export default Control;
export type { ControlCommandSender };
