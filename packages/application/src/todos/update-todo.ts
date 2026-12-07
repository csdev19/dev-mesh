import type { ITodoRepository } from "@dev-mesh/domain/repositories";
import type { UpdateTodo, TodoBase } from "@dev-mesh/domain/schemas";

export async function updateTodo(
  repository: ITodoRepository,
  id: string,
  userId: string,
  data: UpdateTodo,
): Promise<TodoBase | null> {
  return repository.update(id, userId, data);
}
