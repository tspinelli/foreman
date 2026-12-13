import { ForemanError, type ForemanStore, type Task, type TaskInput } from '../core/index.ts';
import { object, teamChoice } from '../core/validation.ts';

export function createWithTeamChoice(store: ForemanStore, project: string, input: TaskInput) {
  return store.createTask(project, input, input.team_choice === undefined ? undefined : task => ({ ...task, team_choice: input.team_choice }));
}

export async function saveTaskTeam(store: Pick<ForemanStore, 'updateTask'>, id: string, input: unknown): Promise<Task> {
  if (!object(input) || !teamChoice(input.team_choice)) throw new ForemanError('Choose an Agents option.');
  return store.updateTask(id, task => {
    if (task.kind !== 'research' || task.team || task.research?.report || !['inbox', 'queued'].includes(task.state))
      throw new ForemanError('You can change Agents before the first report starts.', 409);
    return { ...task, team_choice: input.team_choice };
  });
}
