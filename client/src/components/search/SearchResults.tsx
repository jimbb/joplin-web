import React, { useMemo, useState } from "react";
import { SearchResult } from "@/lib/types";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Skeleton } from "@/components/ui/skeleton";
import { BookmarkPlus, Search, FileText, Paperclip, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { formatRelativeTime, noteCreatedTime, noteUpdatedTime } from "@/lib/format";
import { QueryError } from "@/components/common/QueryError";
import { NOTE_LIST_PAGE_SIZE, SEARCH_SYNTAX_HINT } from "@/lib/ui-constants";
import { PromptDialog } from "@/components/common/Dialogs";
import { NoteSortMenu } from "@/components/notes/NoteSortMenu";
import {
  DEFAULT_SEARCH_SORT,
  SEARCH_SORT_FIELDS,
  SEARCH_SORT_STORAGE_KEY,
  SortChoice,
  loadSort,
  saveSort,
  sortNotes,
} from "@/lib/note-sort";

interface SearchResultsProps {
  query: string;
  results: SearchResult[];
  isLoading?: boolean;
  /** Set when the search failed; shows an error with Retry instead of "No matches" */
  error?: Error | null;
  onRetry?: () => void;
  isRetrying?: boolean;
  selectedNoteId?: string | null;
  onSelectNote: (id: string) => void;
  onClearQuery?: () => void;
  onSaveSearch?: (name: string, query: string) => void;
  isSavingSearch?: boolean;
}

/**
 * Highlights every occurrence of the matched search terms (words or phrases, case-insensitive).
 */
export function HighlightedText({
  text,
  terms,
  className,
}: {
  text: string;
  terms: string[];
  className?: string;
}) {
  if (!text) return null;
  const usable = terms.filter((term) => term.length > 0);
  if (usable.length === 0) {
    return <span className={className}>{text}</span>;
  }

  // Longest first, so a phrase wins over a word it contains
  const escaped = [...usable]
    .sort((a, b) => b.length - a.length)
    .map((term) => term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const parts = text.split(new RegExp(`(${escaped.join("|")})`, "i"));
  const lowerTerms = new Set(usable.map((term) => term.toLowerCase()));

  return (
    <span className={className}>
      {parts.map((part, i) =>
        lowerTerms.has(part.toLowerCase()) ? (
          <mark
            key={i}
            className="bg-primary/20 text-foreground font-semibold rounded-sm px-0.5"
          >
            {part}
          </mark>
        ) : (
          <React.Fragment key={i}>{part}</React.Fragment>
        )
      )}
    </span>
  );
}

/**
 * Middle column while a search runs: the matches, ranked by Relevance (the server's order) unless
 * another sort is picked; the sort is remembered in localStorage.
 */
export function SearchResults({
  query,
  results,
  isLoading = false,
  error = null,
  onRetry,
  isRetrying = false,
  selectedNoteId,
  onSelectNote,
  onClearQuery,
  onSaveSearch,
  isSavingSearch = false,
}: SearchResultsProps) {
  const [saveDialogOpen, setSaveDialogOpen] = useState(false);
  const [renderLimit, setRenderLimit] = useState(NOTE_LIST_PAGE_SIZE);
  const [sort, setSort] = useState<SortChoice>(() =>
    loadSort(SEARCH_SORT_STORAGE_KEY, DEFAULT_SEARCH_SORT, SEARCH_SORT_FIELDS)
  );

  // Reset the progressive slice when the query, result list or sort changes (synchronously during render)
  const [prevQuery, setPrevQuery] = useState(query);
  const [prevResults, setPrevResults] = useState(results);
  const [prevSort, setPrevSort] = useState(sort);
  if (
    query !== prevQuery ||
    sort !== prevSort ||
    (results !== prevResults && (results.length > 0 || prevResults.length > 0))
  ) {
    setPrevQuery(query);
    setPrevResults(results);
    setPrevSort(sort);
    if (renderLimit !== NOTE_LIST_PAGE_SIZE) {
      setRenderLimit(NOTE_LIST_PAGE_SIZE);
    }
  }

  const updateSort = (next: SortChoice) => {
    setSort(next);
    saveSort(SEARCH_SORT_STORAGE_KEY, next);
  };

  const sortedResults = useMemo(() => sortNotes(results, sort), [results, sort]);
  const activeIndex = selectedNoteId ? sortedResults.findIndex((n) => n.id === selectedNoteId) : -1;
  const visibleCount = Math.min(
    sortedResults.length,
    Math.max(renderLimit, activeIndex >= 0 ? activeIndex + 1 : 0)
  );
  const visibleResults = useMemo(() => sortedResults.slice(0, visibleCount), [sortedResults, visibleCount]);

  return (
    <div className="flex flex-col h-full bg-background border-r border-border">
      {/* Header bar */}
      <div className="px-4 py-3.5 border-b border-border flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <Search className="h-4 w-4 text-primary shrink-0" />
          <div className="min-w-0">
            <h3 className="text-sm font-bold text-foreground truncate">Search Results</h3>
            <p className="text-[11px] text-muted-foreground truncate">
              for &ldquo;<span className="text-foreground font-medium">{query}</span>&rdquo;
            </p>
          </div>
        </div>

        <div className="flex items-center gap-1">
          <span className="text-xs text-muted-foreground font-mono">
            {isLoading ? "Searching…" : !error && `${results.length} found`}
          </span>
          <NoteSortMenu sort={sort} onChange={updateSort} fields={SEARCH_SORT_FIELDS} />
          {onSaveSearch && query.trim() && (
            <Button
              variant="ghost"
              size="icon"
              onClick={() => setSaveDialogOpen(true)}
              className="h-7 w-7 text-muted-foreground hover:text-foreground"
              aria-label="Save search"
              title="Pin this search to Shortcuts"
            >
              <BookmarkPlus className="h-3.5 w-3.5" />
            </Button>
          )}
          {onClearQuery && (
            <Button
              variant="ghost"
              size="icon"
              onClick={onClearQuery}
              className="h-7 w-7 text-muted-foreground hover:text-foreground"
              aria-label="Clear search"
            >
              <X className="h-3.5 w-3.5" />
            </Button>
          )}
        </div>
      </div>

      {/* Results content */}
      <ScrollArea
        className="flex-1 min-h-0 p-3 [&>[data-radix-scroll-area-viewport]>div]:block!"
        onScrollCapture={(e) => {
          const el = e.target as HTMLElement;
          if (visibleCount < results.length && el.scrollHeight - el.scrollTop - el.clientHeight < 200) {
            setRenderLimit((prev) => Math.max(prev, visibleCount) + NOTE_LIST_PAGE_SIZE);
          }
        }}
      >
        {isLoading ? (
          <div className="space-y-3">
            {Array.from({ length: 5 }).map((_, i) => (
              <div
                key={i}
                className="p-3.5 rounded-xl border border-border/40 bg-card/20 space-y-2.5"
              >
                <Skeleton className="h-4 w-2/3" />
                <Skeleton className="h-3 w-full" />
                <Skeleton className="h-3 w-4/5" />
              </div>
            ))}
          </div>
        ) : error ? (
          <QueryError message="Search failed" error={error} onRetry={onRetry} isRetrying={isRetrying} />
        ) : results.length === 0 ? (
          <div className="flex flex-col items-center justify-center h-64 text-center px-4">
            <div className="h-12 w-12 rounded-full bg-muted/40 flex items-center justify-center text-muted-foreground mb-3">
              <Search className="h-6 w-6 opacity-40" />
            </div>
            <h4 className="text-sm font-semibold text-foreground">No matches found</h4>
            <p className="text-xs text-muted-foreground mt-1 max-w-[220px]">
              We couldn&apos;t find any notes matching &ldquo;{query}&rdquo;. Try another term.
            </p>
            <p className="text-[11px] text-muted-foreground/80 mt-3 max-w-[260px] leading-relaxed">
              {SEARCH_SYNTAX_HINT}
            </p>
          </div>
        ) : (
          <div className="space-y-2 pb-6">
            {visibleResults.map((note) => {
              const isActive = selectedNoteId === note.id;
              const relativeTime = formatRelativeTime(noteUpdatedTime(note) || noteCreatedTime(note));

              // Use snippet matches if available from API
              const snippetMatch = note.matches?.snippet;
              const displaySnippet = snippetMatch || note.preview;
              const matchedInAttachment = note.matches?.matchedIn === "attachment" && Boolean(snippetMatch);
              const terms = note.matches?.terms ?? [];

              return (
                <div
                  key={note.id}
                  onClick={() => onSelectNote(note.id)}
                  role="button"
                  tabIndex={0}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      onSelectNote(note.id);
                    }
                  }}
                  className={cn(
                    "group relative flex flex-col gap-1.5 p-3.5 rounded-xl border border-l-2 text-left transition-all duration-150 cursor-pointer outline-hidden focus-visible:ring-2 focus-visible:ring-primary",
                    isActive
                      ? "bg-card border-border border-l-primary"
                      : "bg-transparent border-transparent hover:bg-muted/60"
                  )}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex items-center gap-1.5 min-w-0">
                      <FileText
                        className={cn(
                          "h-4 w-4 shrink-0 transition-colors",
                          isActive ? "text-primary" : "text-muted-foreground group-hover:text-foreground"
                        )}
                      />
                      <h4 className="font-semibold text-sm leading-snug truncate">
                        <HighlightedText
                          text={note.title || "Untitled Note"}
                          terms={terms}
                          className={isActive ? "text-foreground font-bold" : "text-foreground/90"}
                        />
                      </h4>
                    </div>

                    {relativeTime && (
                      <span className="text-[11px] shrink-0 text-muted-foreground font-mono">
                        {relativeTime}
                      </span>
                    )}
                  </div>

                  {displaySnippet && (
                    <p className="text-xs text-muted-foreground line-clamp-2 leading-relaxed">
                      {matchedInAttachment && (
                        <span className="font-medium text-foreground/75">
                          <Paperclip className="inline h-3 w-3 mr-1 align-[-1px]" aria-hidden="true" />
                          Found in attachment:{" "}
                        </span>
                      )}
                      <HighlightedText text={displaySnippet} terms={terms} />
                    </p>
                  )}
                </div>
              );
            })}

            {visibleCount < results.length && (
              <div className="pt-2 text-center">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-8 text-xs text-muted-foreground hover:text-foreground"
                  onClick={() => setRenderLimit((prev) => Math.max(prev, visibleCount) + NOTE_LIST_PAGE_SIZE)}
                >
                  Show more ({results.length - visibleCount} remaining)
                </Button>
              </div>
            )}
          </div>
        )}
      </ScrollArea>

      {onSaveSearch && (
        <PromptDialog
          open={saveDialogOpen}
          onOpenChange={setSaveDialogOpen}
          title="Save search shortcut"
          description={`Query: "${query}"`}
          initialValue={query.slice(0, 50)}
          placeholder="Shortcut name"
          confirmLabel="Save shortcut"
          isPending={isSavingSearch}
          onSubmit={(name) => {
            onSaveSearch(name, query);
            setSaveDialogOpen(false);
          }}
        />
      )}
    </div>
  );
}
