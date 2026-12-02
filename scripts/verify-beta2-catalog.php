<?php
declare(strict_types=1);

use App\Services\ChannelTransitionManifestService;
use App\Services\ChannelTransitionReleaseCatalog;
use App\Services\DeltaUpdateService;
use App\Services\GitHubReleaseProvider;
use App\Services\ManifestSignatureService;
use App\Services\ShellDeltaDeliveryService;
use App\Services\ShellDeltaManifestService;

require getcwd() . '/backend/vendor/autoload.php';
[$script, $assetsRoot, $stableInventory] = $argv;
$feed = 'pos-desktop-updates';
$setup = 'pos-desktop';
$stableTag = 'v0.0.14';
$sourceTag = 'v0.0.15-beta.1';
$candidateTag = 'v0.0.15-beta.2';
$receipts = json_decode(file_get_contents(__DIR__ . '/../baselines/beta2-preserved-releases.json'), true, 16, JSON_THROW_ON_ERROR);
$rawRelease = static function (string $repo, string $tag, bool $prerelease, array $names): array {
    $prefix = "https://github.com/ABDO-TECK/$repo/releases/download/$tag/";
    return [
        'tag_name' => $tag, 'draft' => false, 'prerelease' => $prerelease,
        'assets' => array_map(static fn (string $name): array => ['name' => $name, 'browser_download_url' => $prefix . $name], $names),
    ];
};
$releases = [];
foreach ($receipts as $receipt) {
    $releases[$receipt['repo']][$receipt['tag']] = $rawRelease(
        $receipt['repo'], $receipt['tag'], $receipt['prerelease'], array_column($receipt['assets'], 'name'),
    );
}
$releases[$feed][$candidateTag] = $rawRelease($feed, $candidateTag, true, array_values(array_diff(scandir($assetsRoot), ['.', '..'])));

$provider = new class ($releases, $assetsRoot, $stableInventory) extends GitHubReleaseProvider {
    public function __construct(private array $releases, private string $assets, private string $stableInventory)
    {
        parent::__construct('ABDO-TECK', 'pos-desktop-updates', '');
    }

    protected function executeCurlGet(string $url, array $headers = [], bool $followRedirects = false): array
    {
        if (!preg_match('~^https://api\.github\.com/repos/ABDO-TECK/(pos-desktop(?:-updates)?)/releases(?:/tags/(v[0-9a-z.-]+)|\?per_page=100&page=1)$~D', $url, $match)) {
            throw new RuntimeException('Unexpected staged catalog request: ' . $url);
        }
        $records = $this->releases[$match[1]];
        $body = isset($match[2]) ? ($records[$match[2]] ?? null) : array_values($records);
        return ['ok' => $body !== null, 'body' => json_encode($body, JSON_THROW_ON_ERROR), 'http_code' => $body === null ? 404 : 200,
            'curl_error' => '', 'curl_errno' => 0, 'response_headers' => []];
    }

    public function fetchAssetContent(string $url): array
    {
        $name = basename($url);
        $file = match (true) {
            str_contains($url, '/v0.0.15-beta.2/') => $this->assets . '/' . $name,
            str_contains($url, '/v0.0.14/') && $name === 'deployment-inventory.json' => $this->stableInventory,
            default => throw new RuntimeException('Unexpected staged release asset request: ' . $url),
        };
        return ['ok' => true, 'content' => file_get_contents($file)];
    }

    public function fetchBoundedAssetContent(string $url, int $maxBytes): ?string
    {
        $raw = $this->fetchAssetContent($url)['content'];
        return is_string($raw) && strlen($raw) <= $maxBytes ? $raw : null;
    }
};
$require = static function (bool $valid, string $message): void {
    if (!$valid) {
        throw new RuntimeException($message);
    }
};
$key = __DIR__ . '/../update_public_key.pem';
$signatures = new ManifestSignatureService($key, [], false, false);
$shell = new ShellDeltaDeliveryService($provider, new ShellDeltaManifestService($signatures), new DeltaUpdateService(), $signatures);
$ordinary = $provider->getLatestRelease('beta', substr($sourceTag, 1));
$require($ordinary['ok'] && $ordinary['tag_name'] === $candidateTag, 'The beta.1 installed base cannot discover beta.2.');
$selected = $shell->inspect($ordinary + ['version' => $ordinary['latest_version']], substr($sourceTag, 1), 'beta', substr($stableTag, 1));
$require(isset($selected['descriptor']) && count($selected['binary_assets']) === 3, 'The original beta.1 updater cannot accept the signed Format 2 and binary assets.');
$stableOrdinary = $provider->getLatestRelease('stable', substr($stableTag, 1));
$require($stableOrdinary['ok'] && $stableOrdinary['tag_name'] !== $candidateTag, 'The ordinary stable release selection includes beta.2.');

$catalog = new ChannelTransitionReleaseCatalog($provider);
$transition = new ChannelTransitionManifestService($signatures);
$index = $transition->verifyIndex(
    file_get_contents($assetsRoot . '/channel-transitions.json'),
    file_get_contents($assetsRoot . '/channel-transitions.sig'),
    $releases[$feed][$candidateTag],
);
$require($index['ok'], 'The signed transition index is ineligible.');
$candidates = [
    ['stable', $stableTag, $setup, $stableInventory],
    ['beta', $candidateTag, $feed, $assetsRoot . '/deployment-inventory.json'],
];
foreach ([[0, 1], [1, 0]] as [$from, $to]) {
    [$channel, $tag, $repo, $inventoryPath] = $candidates[$from];
    [$targetChannel, $targetTag, $targetRepo] = $candidates[$to];
    $installed = [
        'version' => substr($tag, 1), 'channel' => $channel, 'source_repo' => $repo,
        'release' => $releases[$repo][$tag], 'inventory_sha256' => hash_file('sha256', $inventoryPath),
        'inventory' => json_decode(file_get_contents($inventoryPath), true, 16, JSON_THROW_ON_ERROR),
        'shell_sha256' => $selected['descriptor']['source_native_shell']['sha256'],
    ];
    $resolved = $catalog->resolve($targetChannel, $installed);
    $require($resolved['ok'] && $resolved['target']['repo'] === $targetRepo && $resolved['target']['tag'] === $targetTag
        && $resolved['carrier']['tag_name'] === $candidateTag, 'The staged catalog cannot resolve the requested channel transition.');
    $types = [];
    foreach ($index['index']['entries'] as $entry) {
        if ($entry['from_version'] !== $installed['version'] || $entry['version'] !== substr($targetTag, 1)) {
            continue;
        }
        $descriptor = $transition->verify(
            file_get_contents($assetsRoot . '/' . $entry['descriptor']),
            file_get_contents($assetsRoot . '/' . $entry['signature']),
            $resolved['carrier'], $installed, $resolved['target'],
        );
        $require($descriptor['ok'], 'The selected transition descriptor is incompatible: ' . ($descriptor['reason_code'] ?? 'unknown'));
        $require(ChannelTransitionReleaseCatalog::asset($resolved['carrier'], $descriptor['descriptor']['package']['asset']) !== null,
            'The selected transition package is unavailable.');
        $types[] = $entry['type'];
    }
    sort($types);
    $require($types === ['delta', 'full'], 'Expected both signed transition paths for the original Setup shell.');
}
echo "Verified staged ordinary beta and stable catalog selection plus both signed channel transitions.\n";
