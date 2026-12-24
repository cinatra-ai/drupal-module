<?php

declare(strict_types=1);

namespace Drupal\cinatra;

use Drupal\Core\Cache\Cache;
use GuzzleHttp\Exception\GuzzleException;

/**
 * The widget theme: the colours of the chrome around the frame.
 *
 * The launcher and the panel header are drawn by this site; the frame inside
 * is the Cinatra instance. The chrome shows the colours of the theme that the
 * instance runs. The instance serves them as one small style sheet.
 *
 * THIS SERVER reads that file, never the browser. The widget promises that
 * the page makes no request to the instance before the panel opens, and a
 * Drupal.org module may make no undisclosed third-party browser request. No
 * credential leaves with the request: the file is public.
 *
 * THE TEXT OF THE RESPONSE IS NEVER PRINTED. parse() holds the whole body to
 * one anchored grammar and gives back a map of known names to `#rrggbb`
 * values. Only that map is cached, and css() holds each value to `#rrggbb`
 * again before it reaches the page, under names this class writes itself.
 *
 * When the read fails, nothing is printed. The style sheet and the widget
 * script then show CSS system colours in light, and the stock dark values of
 * the default theme in dark.
 *
 * DARK (format 2). The instance adds the dark values of its theme. They are
 * printed under the dark names (darkRoles()), on the same elements. The style
 * sheet and the widget script read them only when the visitor prefers dark
 * (prefers-color-scheme), so this server needs no media query. With format 1
 * there is no dark value, and the dark chrome shows the stock dark values.
 */
final class WidgetTheme {

  /**
   * The path of the theme file on the instance.
   */
  public const PATH = '/embed/widget-theme.css';

  /**
   * The format version this class asks for (`?format=`).
   *
   * It reads this one and format 1, which an instance released before
   * format 2 sends.
   */
  public const FORMAT = 2;

  /**
   * Seconds a good read is kept.
   */
  public const TTL = 900;

  /**
   * Seconds a failed read is kept.
   */
  public const MISS_TTL = 300;

  /**
   * Upper bound on the theme file. The real file is under 1200 bytes.
   */
  public const MAX_BYTES = 2048;

  /**
   * The cache tag of each page that prints the theme.
   */
  public const CACHE_TAG = 'cinatra_widget_theme';

  /**
   * The custom properties of the widget theme that this module reads.
   */
  public const ROLES = [
    '--cinatra-widget-surface',
    '--cinatra-widget-foreground',
    '--cinatra-widget-border',
    '--cinatra-widget-header',
    '--cinatra-widget-muted-foreground',
    '--cinatra-widget-hover',
    '--cinatra-widget-hover-foreground',
    '--cinatra-widget-frame',
    '--cinatra-widget-launcher',
    '--cinatra-widget-launcher-border',
    '--cinatra-widget-logo',
  ];

  /**
   * The names under which this module prints the dark values.
   *
   * @return string[]
   *   Each role of ROLES with the prefix `--cinatra-widget-dark-`, in the
   *   same order.
   */
  public static function darkRoles(): array {
    return array_map(
      static fn (string $role): string => '--cinatra-widget-dark-' . substr($role, strlen('--cinatra-widget-')),
      self::ROLES
    );
  }

  /**
   * Parses the widget theme file of the instance.
   *
   * The whole body must match one anchored grammar, of format 1 or format 2:
   *
   * - format 1: one comment line, then one `:root{...}` rule with the light
   *   values;
   * - format 2: one comment line, the same light rule, then one
   *   `@media (prefers-color-scheme: dark){:root{...}}` rule with the dark
   *   values.
   *
   * The light values apply whole or not at all. Each light declaration is
   * `--cinatra-widget-<name>:#rrggbb`. A body of another version, a light rule
   * with a name twice or without each role this module knows, and a body with
   * any other character outside the dark rule give an empty map.
   *
   * The dark values follow the same rule on their own. A dark rule that does
   * not hold each role once as `#rrggbb` (a value of another notation, a name
   * twice, a role absent) drops every dark value, and the light values stay.
   * The dark chrome then shows the stock dark values. The dark rule holds no
   * brace and no line end, so the grammar of the body stays anchored.
   *
   * @param string $body
   *   The response body.
   *
   * @return array<string, string>
   *   Known property name => `#rrggbb`: the light roles, then the dark names
   *   when the body has dark values. Empty when the body is refused.
   */
  public static function parse(string $body): array {
    if ($body === '' || strlen($body) > self::MAX_BYTES) {
      return [];
    }
    $declaration = '--cinatra-widget-[a-z-]{1,40}:#[0-9a-f]{6}';
    $rule = $declaration . '(?:;' . $declaration . '){0,31}';
    $grammar1 = '/\A\/\* cinatra-widget-theme format=1 pack=[a-z0-9-]{1,32} mode=light \*\/\n'
      . ':root\{(' . $rule . ')\}\n\z/';
    $grammar2 = '/\A\/\* cinatra-widget-theme format=2 pack=[a-z0-9-]{1,32} mode=light,dark \*\/\n'
      . ':root\{(' . $rule . ')\}\n'
      . '@media \(prefers-color-scheme: dark\)\{:root\{([^{}\r\n]*)\}\}\n\z/';
    if (preg_match($grammar1, $body, $match) === 1) {
      $light = self::parseRule($match[1]);
      $dark = [];
    }
    elseif (preg_match($grammar2, $body, $match) === 1) {
      $light = self::parseRule($match[1]);
      // The dark rule is held to the strict grammar here, apart from the
      // light rule: a dark rule that fails it drops only the dark values.
      $dark = preg_match('/\A' . $rule . '\z/', $match[2]) === 1 ? self::parseRule($match[2]) : [];
    }
    else {
      return [];
    }
    if ($light === NULL || $light === []) {
      return [];
    }
    $values = $light;
    if ($dark !== NULL && $dark !== []) {
      foreach (array_combine(self::ROLES, self::darkRoles()) as $role => $darkName) {
        $values[$darkName] = $dark[$role];
      }
    }
    return $values;
  }

  /**
   * Reads the declarations of one rule of the widget theme.
   *
   * A name this module does not know is left out, so the instance can add a
   * role. The values of one mode apply whole or not at all, because a ground
   * of the theme with an ink of the fallback (or the reverse) can be
   * unreadable.
   *
   * @param string $declarations
   *   The text between the braces of the rule, already held to the strict
   *   grammar.
   *
   * @return array<string, string>|null
   *   Role => `#rrggbb`; empty when a role is absent; NULL when a name is
   *   there twice (the values of that mode are refused).
   */
  private static function parseRule(string $declarations): ?array {
    $seen = [];
    $values = [];
    foreach (explode(';', $declarations) as $pair) {
      [$name, $hex] = explode(':', $pair, 2);
      if (isset($seen[$name])) {
        return NULL;
      }
      $seen[$name] = TRUE;
      if (in_array($name, self::ROLES, TRUE)) {
        $values[$name] = $hex;
      }
    }
    return count($values) === count(self::ROLES) ? $values : [];
  }

  /**
   * Writes the theme as one CSS rule on the elements this module renders.
   *
   * The rule sits on the host element of the widget and on the fallback
   * chrome, not on `:root`, so no other part of the page takes the
   * properties. One light role that is absent or not a lower-case `#rrggbb`
   * gives '': the theme applies whole or not at all, whatever the cache
   * holds. The dark names follow the same rule on their own: one bad dark
   * value drops every dark value, and the light values stay.
   *
   * @param array<mixed> $values
   *   The map that read() or parse() gave.
   *
   * @return string
   *   The CSS text, or '' when there is no whole theme.
   */
  public static function css(array $values): string {
    $light = self::declarations($values, self::ROLES);
    if ($light === []) {
      return '';
    }
    $declarations = array_merge($light, self::declarations($values, self::darkRoles()));
    return '#cinatra-root,#cw-fallback-btn,#cw-fallback-error{' . implode(';', $declarations) . '}';
  }

  /**
   * The declarations for a list of names, or [] when one value is bad.
   *
   * @param array<mixed> $values
   *   The map that read() or parse() gave.
   * @param string[] $names
   *   The property names, in order.
   *
   * @return string[]
   *   `name:#rrggbb` for each name, or [] when one is absent or not a
   *   lower-case `#rrggbb`.
   */
  private static function declarations(array $values, array $names): array {
    $out = [];
    foreach ($names as $name) {
      $hex = $values[$name] ?? NULL;
      if (!is_string($hex) || preg_match('/\A#[0-9a-f]{6}\z/', $hex) !== 1) {
        return [];
      }
      $out[] = $name . ':' . $hex;
    }
    return $out;
  }

  /**
   * Reads the theme from the instance, with a cache.
   *
   * A good read is kept for TTL seconds and a failed read (an empty map) for
   * MISS_TTL seconds, so an instance that is down costs one short request in
   * that time. The read holds its place in the cache before the request, so
   * two pages that render in the same moment make one request. When a read
   * gives other values than the read before, the cache tag of the pages that
   * print the theme is invalidated.
   *
   * The request is a GET with no credential and no redirect, to the
   * server-to-server base of the configured instance, and only when the SSRF
   * guard allows that URL.
   *
   * @param string $cinatraUrl
   *   The configured Cinatra URL (trailing slash trimmed).
   *
   * @return array<string, string>
   *   Known property name => `#rrggbb`. Empty when there is no theme.
   */
  public static function read(string $cinatraUrl): array {
    if ($cinatraUrl === '') {
      return [];
    }
    $endpoint = ServerBase::resolve($cinatraUrl, \Drupal::logger('cinatra')) . self::PATH . '?format=' . self::FORMAT;
    $cid = 'cinatra:widget_theme:' . hash('sha256', $endpoint . '|' . self::FORMAT);
    $cache = \Drupal::cache();
    $hit = $cache->get($cid);
    if ($hit !== FALSE && is_array($hit->data)) {
      return $hit->data;
    }
    $now = \Drupal::time()->getRequestTime();
    $cache->set($cid, [], $now + 30);

    $values = [];
    if (Ssrf::isAllowedUrl($endpoint)) {
      try {
        $response = \Drupal::httpClient()->request('GET', $endpoint, [
          'timeout' => 2,
          'connect_timeout' => 2,
          'http_errors' => FALSE,
          'allow_redirects' => FALSE,
          'stream' => TRUE,
          'headers' => ['Accept' => 'text/css'],
        ]);
        if ($response->getStatusCode() === 200) {
          $values = self::parse($response->getBody()->read(self::MAX_BYTES + 1));
        }
      }
      catch (GuzzleException | \RuntimeException $e) {
        // A transport error is a failed read: system colours show.
        $values = [];
      }
    }
    $cache->set($cid, $values, $now + ($values === [] ? self::MISS_TTL : self::TTL));

    // The pages that print the theme are cached with CACHE_TAG. Tell them
    // only when the colours changed.
    $last_cid = $cid . ':last';
    $last = $cache->get($last_cid);
    if ($last === FALSE || $last->data !== $values) {
      $cache->set($last_cid, $values);
      if ($last !== FALSE) {
        Cache::invalidateTags([self::CACHE_TAG]);
      }
    }
    return $values;
  }

}
