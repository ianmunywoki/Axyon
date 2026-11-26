import { CircleAlert } from 'lucide-react';

export function ErrorNote({ message }: { message: string | null | undefined }) {
  if (!message) return null;
  return (
    <div className="alert alert-critical" role="alert">
      <CircleAlert size={16} aria-hidden />
      <span>{message}</span>
    </div>
  );
}
